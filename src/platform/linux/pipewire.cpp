/**
 * @file src/platform/linux/pipewire.cpp
 * @brief Shared classes for pipewire-based capture methods.
 */
// standard includes
#include <fstream>
#include <sys/stat.h>

// lib includes
#include <gio/gio.h>
#include <gio/gunixfdlist.h>
#include <libdrm/drm_fourcc.h>
#include <pipewire/pipewire.h>
#include <spa/param/video/format-utils.h>
#include <spa/param/video/type-info.h>
#include <spa/pod/builder.h>

// local includes
#include "cuda.h"
#include "graphics.h"
#include "pipewire_capture.h"
#include "src/main.h"
#include "src/platform/common.h"
#include "src/steamos_virtual_session.h"
#include "src/video.h"
#include "vaapi.h"
#include "vulkan_encode.h"
#include "wayland.h"

#if !PW_CHECK_VERSION(1, 6, 0)
constexpr int SPA_VIDEO_TRANSFER_SMPTE2084 = 14;  ///< Protocol or platform constant for spa video transfer smpte2084.
#endif

#if PW_CHECK_VERSION(0, 3, 75)
// Runtime linked library version checks are available. Check for pipewire 0.3.64 which documented object serial support and deprecated node id.
const bool SUNSHINE_USE_PIPEWIRE_OBJECT_SERIAL = pw_check_library_version(0, 3, 64);
#elifdef PW_KEY_TARGET_OBJECT
// Runtime linked library version checks are UNAVAILABLE but necessary PW_KEY_TARGET_OBJECT for object serial support is available.
constexpr bool SUNSHINE_USE_PIPEWIRE_OBJECT_SERIAL = true;
#else
// Pipewire object serials are unsupported without PW_KEY_TARGET_OBJECT (we define it here so compilation won't break but don't use it).
constexpr bool SUNSHINE_USE_PIPEWIRE_OBJECT_SERIAL = false;  ///< Whether PipeWire object serials should be used for matching.
  /**
   * @def PW_KEY_TARGET_OBJECT
   * @brief Macro for PW KEY TARGET OBJECT.
   */
  #define PW_KEY_TARGET_OBJECT "target.object"
#endif

namespace {
  // Buffer and limit constants
  constexpr int SPA_POD_BUFFER_SIZE = 4096;
  constexpr int MAX_PARAMS = 200;
  constexpr int MAX_DMABUF_FORMATS = 200;
  constexpr int MAX_DMABUF_MODIFIERS = 200;
  constexpr uint32_t SPA_FORMAT_VIDEO_GAMESCOPE_REQUESTED_SIZE = 0x70000;  ///< Gamescope's private requested capture-size property.
}  // namespace

using namespace std::literals;

namespace pipewire {
  constexpr std::size_t pending_dma_buf_limit {1};  ///< Latest PipeWire DMA-BUF retained for low-latency capture.

  /**
   * @brief PipeWire stream state shared with outstanding DMA-BUF image leases.
   */
  struct buffer_release_state_t {
    std::mutex mutex;  ///< Serializes stream teardown and buffer returns.
    struct pw_thread_loop *loop {nullptr};  ///< PipeWire loop used to return buffers safely.
    struct pw_stream *stream {nullptr};  ///< Active stream owning leased buffers.
    std::atomic<bool> active {false};  ///< Whether outstanding leases may return buffers.

    /**
     * @brief Return one leased buffer exactly once while the stream is active.
     *
     * @param buffer PipeWire buffer retained by a captured image.
     */
    void release(struct pw_buffer *buffer) {
      if (!buffer || !loop || !active.load(std::memory_order_acquire)) {
        return;
      }
      const bool lock_needed {!pw_thread_loop_in_thread(loop)};
      if (lock_needed) {
        pw_thread_loop_lock(loop);
      }
      {
        std::scoped_lock lock {mutex};
        if (active.load(std::memory_order_acquire) && stream) {
          pw_stream_queue_buffer(stream, buffer);
        }
      }
      if (lock_needed) {
        pw_thread_loop_unlock(loop);
      }
    }

    /**
     * @brief Disable future buffer returns before destroying the PipeWire stream.
     */
    void deactivate() {
      std::scoped_lock lock {mutex};
      active.store(false, std::memory_order_release);
      stream = nullptr;
    }
  };

  /**
   * @brief RAII lease retaining a PipeWire buffer until its image is reusable.
   */
  struct buffer_lease_t {
    std::shared_ptr<buffer_release_state_t> state;  ///< Stream state used for safe release.
    struct pw_buffer *buffer {nullptr};  ///< Retained PipeWire buffer.

    /**
     * @brief Retain one PipeWire buffer for a captured image.
     *
     * @param release_state Shared stream state used for safe release.
     * @param source_buffer PipeWire buffer retained until destruction.
     */
    buffer_lease_t(std::shared_ptr<buffer_release_state_t> release_state, struct pw_buffer *source_buffer):
        state(std::move(release_state)),
        buffer(source_buffer) {
    }

    buffer_lease_t(const buffer_lease_t &) = delete;
    buffer_lease_t &operator=(const buffer_lease_t &) = delete;

    /**
     * @brief Return the retained buffer when the final image reference releases it.
     */
    ~buffer_lease_t() {
      state->release(buffer);
    }
  };

  /**
   * @brief PipeWire SPA format mapped to Sunshine pixel format.
   */
  struct format_map_t {
    uint64_t fourcc;  ///< DRM fourcc pixel format.
    int32_t pw_format;  ///< Matching PipeWire SPA video format.
  };

  static constexpr std::array<format_map_t, 7> format_map = {{
    {DRM_FORMAT_XBGR2101010, SPA_VIDEO_FORMAT_xBGR_210LE},
    {DRM_FORMAT_BGRA1010102, SPA_VIDEO_FORMAT_ARGB_210LE},
    {DRM_FORMAT_RGBA1010102, SPA_VIDEO_FORMAT_ABGR_210LE},
    {DRM_FORMAT_ABGR2101010, SPA_VIDEO_FORMAT_RGBA_102LE},
    {DRM_FORMAT_ARGB2101010, SPA_VIDEO_FORMAT_BGRA_102LE},
    {DRM_FORMAT_ARGB8888, SPA_VIDEO_FORMAT_BGRA},
    {DRM_FORMAT_XRGB8888, SPA_VIDEO_FORMAT_BGRx},
  }};

  /**
   * @brief PipeWire capture state shared with callback threads.
   */
  struct shared_state_t {
    std::atomic<int> negotiated_width {0};  ///< Width negotiated with PipeWire for the stream.
    std::atomic<int> negotiated_height {0};  ///< Height negotiated with PipeWire for the stream.
    std::atomic<int> pixel_format {SPA_VIDEO_FORMAT_UNKNOWN};  ///< Raw PipeWire format selected for captured frames.
    std::atomic<int> color_primaries {0};  ///< PipeWire color-primaries metadata for the stream.
    std::atomic<int> transfer_function {0};  ///< PipeWire transfer-function metadata for the stream.
    std::atomic<bool> stream_dead {false};  ///< Whether the PipeWire stream has been destroyed.
    pw_stream_state previous_state;  ///< Previous PipeWire stream state reported by callbacks.
    pw_stream_state current_state;  ///< Current PipeWire stream state reported by callbacks.
    std::string err_msg;  ///< Last PipeWire error message reported by the stream.
  };

  /**
   * @brief Metadata copied while a PipeWire buffer is owned by the callback.
   */
  struct frame_metadata_t {
    std::chrono::steady_clock::time_point arrival_time {};  ///< Local monotonic source-arrival timestamp.
    std::optional<std::uint64_t> pts;  ///< Producer presentation timestamp when supplied.
    std::optional<std::uint64_t> seq;  ///< Producer sequence number when supplied.
    std::optional<bool> damage;  ///< Whether VideoDamage explicitly reports changed pixels.
    std::optional<std::uint32_t> flags;  ///< SPA chunk flags copied before the buffer is returned.
  };

  /**
   * @brief One retained DMA-BUF and metadata in producer order.
   */
  struct pending_buffer_t {
    struct pw_buffer *buffer {nullptr};  ///< PipeWire buffer retained until capture accepts it.
    frame_metadata_t metadata;  ///< Metadata sampled at callback arrival.
  };

  /**
   * @brief PipeWire stream handle, format, and shared state pointer.
   */
  struct stream_data_t {
    struct pw_stream *stream;  ///< PipeWire stream handle used for screencast frames.
    struct spa_hook stream_listener;  ///< Hook registering callbacks on the PipeWire stream.
    struct spa_video_info format;  ///< Negotiated PipeWire video format.
    pipewire_capture::bounded_source_queue_t<pending_buffer_t> pending_dma_bufs {pending_dma_buf_limit};  ///< Latest DMA-BUF waiting for capture.
    frame_metadata_t current_memory_metadata;  ///< Metadata paired with the current MemPtr staging copy.
    std::shared_ptr<buffer_release_state_t> release_state;  ///< State shared with outstanding image leases.
    uint64_t drm_format;  ///< DRM format.
    std::shared_ptr<shared_state_t> shared;  ///< State shared between PipeWire callbacks and the capture backend.
    std::mutex frame_mutex;  ///< Synchronizes access to the current PipeWire frame.
    std::condition_variable frame_cv;  ///< Signals arrival or release of a PipeWire frame.
    size_t local_stride = 0;  ///< Local stride.
    bool frame_ready = false;  ///< Whether a PipeWire frame is ready to consume.
    std::optional<std::int64_t> last_received_pts;  ///< Previous valid PTS observed by the callback.
    bool first_buffer_logged = false;  ///< Whether the first producer-buffer diagnostic has been emitted.
    // Two distinct memory pools
    std::vector<uint8_t> buffer_a;  ///< First staging buffer used for CPU-copy PipeWire frames.
    std::vector<uint8_t> buffer_b;  ///< Second staging buffer used for CPU-copy PipeWire frames.
    // Points to the buffer currently owned by fill_img
    std::vector<uint8_t> *front_buffer;  ///< Staging buffer currently readable by `fill_img`.
    // Points to the buffer currently being written by on_process
    std::vector<uint8_t> *back_buffer;  ///< Staging buffer currently writable by PipeWire callbacks.

    stream_data_t():
        front_buffer(&buffer_a),
        back_buffer(&buffer_b) {}
  };

  /**
   * @brief DMA-BUF format and modifier list advertised by PipeWire.
   */
  struct dmabuf_format_info_t {
    int32_t format;  ///< PipeWire SPA video format being advertised.
    std::vector<uint64_t> modifiers;  ///< DRM format modifiers supported for the format.
  };

  /**
   * @brief Pipewire image assembled for encoding.
   */
  struct img_descriptor_t: public egl::img_descriptor_t {
    std::shared_ptr<buffer_lease_t> buffer_lease;  ///< Source buffer retained through encode conversion.

    /**
     * @brief Release the previous PipeWire buffer and close duplicated DMA-BUF descriptors.
     */
    void reset() {
      buffer_lease.reset();
      egl::img_descriptor_t::reset();
    }

    ~img_descriptor_t() override {
      reset();
      // Only free buffers this image actually owns. The memory-buffer capture
      // path points img->data at the PipeWire staging vector (front_buffer),
      // which is owned by pipewire_t -- deleting it here corrupts the heap.
      if (data && data_owned) {
        delete[] data;
      }
      data = nullptr;
      data_owned = false;
    }

    bool data_owned = false;  ///< Whether img->data is owned by this image and must be freed.
  };

  /**
   * @brief PipeWire core, context, and stream setup used for screencast capture.
   */
  class pipewire_t {
  public:
    pipewire_t():
        loop(pw_thread_loop_new("Pipewire thread", nullptr)),
        release_state(std::make_shared<buffer_release_state_t>()) {
      release_state->loop = loop;
      stream_data.release_state = release_state;
      BOOST_LOG(debug) << "[pipewire] Start PW thread loop"sv;
      pw_thread_loop_start(loop);
    }

    ~pipewire_t() {
      BOOST_LOG(debug) << "[pipewire] Destroying pipewire_t"sv;
      pw_thread_loop_lock(loop);

      // Lock the frame mutex to stop fill_img
      BOOST_LOG(debug) << "[pipewire] Stop fill_img"sv;
      {
        std::scoped_lock lock(stream_data.frame_mutex);
        stream_data.frame_ready = false;
        stream_data.pending_dma_bufs.drain([&](const pending_buffer_t &pending) {
          if (stream_data.stream) {
            pw_stream_queue_buffer(stream_data.stream, pending.buffer);
          }
        });
      }
      release_state->deactivate();

      // Release pipewire stream
      if (stream_data.stream) {
        BOOST_LOG(debug) << "[pipewire] Disconnect stream"sv;
        pw_stream_disconnect(stream_data.stream);
        BOOST_LOG(debug) << "[pipewire] Destroy stream"sv;
        pw_stream_destroy(stream_data.stream);
        stream_data.stream = nullptr;
      }
      // Release pipewire core
      if (core) {
        BOOST_LOG(debug) << "[pipewire] Disconnect PW core"sv;
        pw_core_disconnect(core);
        core = nullptr;
      }
      // Release pipewire context
      if (context) {
        BOOST_LOG(debug) << "[pipewire] Destroy PW context"sv;
        pw_context_destroy(context);
        context = nullptr;
      }
      // Release pipewire file descriptor
      if (fd >= 0) {
        BOOST_LOG(debug) << "[pipewire] Close pipewire_fd"sv;
        close(fd);
      }
      // Release pipewire thread loop
      BOOST_LOG(debug) << "[pipewire] Stop PW thread loop"sv;
      pw_thread_loop_unlock(loop);
      pw_thread_loop_stop(loop);
      BOOST_LOG(debug) << "[pipewire] Destroy PW thread loop"sv;
      pw_thread_loop_destroy(loop);
    }

    /**
     * @brief Return the mutex protecting PipeWire frame state.
     *
     * @return Mutex used by producer and capture threads.
     */
    std::mutex &frame_mutex() {
      return stream_data.frame_mutex;
    }

    /**
     * @brief Return the condition variable signaled when frame state changes.
     *
     * @return Condition variable used to wait for frames or shutdown.
     */
    std::condition_variable &frame_cv() {
      return stream_data.frame_cv;
    }

    /**
     * @brief Check whether frame ready.
     *
     * @return True when PipeWire has delivered a frame ready for capture.
     */
    bool is_frame_ready() const {
      return stream_data.frame_ready || !stream_data.pending_dma_bufs.empty();
    }

    /**
     * @brief Check and log whether the active session will require Sunshine to perform pacing.
     *
     * @param requested_framerate The framerate that we requested.
     * @param requested_delay The delay corresponding to the requested framerate.
     * @return True when Sunshine pacing is required.
     */
    bool is_pacing_required(AVRational requested_framerate, std::chrono::nanoseconds requested_delay) {
      AVRational negotiated_rate =
        {
          static_cast<int32_t>(stream_data.format.info.raw.max_framerate.num),
          static_cast<int32_t>(stream_data.format.info.raw.max_framerate.denom)
        };
      int rate_comparison = av_cmp_q(negotiated_rate, requested_framerate);
      bool variable_rate = negotiated_rate.num == 0 && negotiated_rate.den == 1;
      bool pacing_required = variable_rate || rate_comparison > 0;

      if (!variable_rate && rate_comparison < 0) {
        BOOST_LOG(warning)
          << "[pipewire] Sunshine frame pacing: disabled (negotiated rate lower than requested rate)"sv;
      } else {
        BOOST_LOG(info) << "[pipewire] Sunshine frame pacing: "sv
                        << (pacing_required ? std::format("enabled ({}ms)", std::chrono::duration<double, std::milli>(requested_delay).count()) : "disabled (event-driven capture)");
      }

      return pacing_required;
    }

    /**
     * @brief Set frame ready.
     *
     * @param ready Whether the PipeWire frame is ready for capture.
     */
    void set_frame_ready(bool ready) {
      stream_data.frame_ready = ready;
    }

    /**
     * @brief Initialize PipeWire core objects and optional stream negotiation.
     *
     * @param stream_fd Stream fd.
     * @param stream_node Stream node.
     * @param stream_object_serial Stream object serial.
     * @param shared_state Shared state.
     * @return 0 on success; nonzero or negative platform status on failure.
     */
    int init(const int stream_fd, const uint32_t stream_node, const uint64_t stream_object_serial, std::shared_ptr<shared_state_t> shared_state) {
      fd = stream_fd;
      node = stream_node;
      object_serial = stream_object_serial;
      stream_data.shared = std::move(shared_state);

      pw_thread_loop_lock(loop);
      BOOST_LOG(debug) << "[pipewire] Setup PW context"sv;
      context = pw_context_new(pw_thread_loop_get_loop(loop), nullptr, 0);
      if (context) {
        BOOST_LOG(debug) << "[pipewire] Connect PW context to fd"sv;
        if (fd >= 0) {
          core = pw_context_connect_fd(context, fd, nullptr, 0);
          // PipeWire consumes a descriptor supplied to pw_context_connect_fd(),
          // including its failure path. Never close a potentially reused fd.
          fd = -1;
        } else {
          core = pw_context_connect(context, nullptr, 0);
        }
        if (core) {
          pw_core_add_listener(core, &core_listener, &core_events, nullptr);
        } else {
          BOOST_LOG(debug) << "[pipewire] Failed to connect to PW core. Error: "sv << errno << "(" << strerror(errno) << ")"sv;
          pw_thread_loop_unlock(loop);
          return -1;
        }
      } else {
        BOOST_LOG(debug) << "[pipewire] Failed to setup PW context. Error: "sv << errno << "(" << strerror(errno) << ")"sv;
        pw_thread_loop_unlock(loop);
        return -1;
      }

      pw_thread_loop_unlock(loop);
      return 0;
    }

    /**
     * @brief Create the PipeWire stream if it is not already active.
     *
     * @param mem_type Mem type.
     * @param width Frame or display width in pixels.
     * @param height Frame or display height in pixels.
     * @param refresh_numerator Refresh-rate numerator.
     * @param refresh_denominator Refresh-rate denominator.
     * @param dmabuf_infos Dmabuf infos.
     * @param n_dmabuf_infos N dmabuf infos.
     * @param display_is_nvidia Display is nvidia.
     * @return 0 when the PipeWire stream is configured; nonzero on negotiation failure.
     */
    int ensure_stream(const platf::mem_type_e mem_type, const uint32_t width, const uint32_t height, const uint32_t refresh_numerator, const uint32_t refresh_denominator, const struct dmabuf_format_info_t *dmabuf_infos, const int n_dmabuf_infos, const bool display_is_nvidia) {
      pw_thread_loop_lock(loop);
      int result = 0;
      if (!stream_data.stream) {
        if (!core) {
          BOOST_LOG(debug) << "[pipewire] PW core not available. Cannot ensure stream."sv;
          pw_thread_loop_unlock(loop);
          return -1;
        }

        struct pw_properties *props = pw_properties_new(PW_KEY_MEDIA_TYPE, "Video", PW_KEY_MEDIA_CATEGORY, "Capture", PW_KEY_MEDIA_ROLE, "Screen", nullptr);

        BOOST_LOG(debug) << "[pipewire] Create PW stream"sv;
        stream_data.stream = pw_stream_new(core, "Sunshine Video Capture", props);
        {
          std::scoped_lock lock {release_state->mutex};
          release_state->stream = stream_data.stream;
          release_state->active.store(true, std::memory_order_release);
        }
        pw_stream_add_listener(stream_data.stream, &stream_data.stream_listener, &stream_events, &stream_data);

        std::array<uint8_t, SPA_POD_BUFFER_SIZE> buffer;
        struct spa_pod_builder pod_builder = SPA_POD_BUILDER_INIT(buffer.data(), buffer.size());

        int n_params = 0;
        std::array<const struct spa_pod *, MAX_PARAMS> params;

        // Add preferred parameters for DMA-BUF with modifiers
        // Use DMA-BUF for VAAPI, or for CUDA when the display GPU is NVIDIA (pure NVIDIA system).
        // On hybrid GPU systems (Intel+NVIDIA), DMA-BUFs come from the Intel GPU and cannot
        // be imported into CUDA, so we fall back to memory buffers in that case.
        bool use_dmabuf = n_dmabuf_infos > 0 && (mem_type == platf::mem_type_e::vaapi ||
                                                 mem_type == platf::mem_type_e::vulkan ||
                                                 (mem_type == platf::mem_type_e::cuda && display_is_nvidia));
        if (use_dmabuf) {
          for (int i = 0; i < n_dmabuf_infos; i++) {
            auto format_param = build_format_parameter(&pod_builder, width, height, refresh_numerator, refresh_denominator, dmabuf_infos[i].format, dmabuf_infos[i].modifiers.data(), static_cast<int>(dmabuf_infos[i].modifiers.size()));
            params[n_params] = format_param;
            n_params++;
          }
        }

        // Add fallback for memptr
        for (const auto &fmt : format_map) {
          auto format_param = build_format_parameter(&pod_builder, width, height, refresh_numerator, refresh_denominator, fmt.pw_format, nullptr, 0);
          params[n_params] = format_param;
          n_params++;
        }

        // Connection via pipewire object serial if it is supported and the serial is valid (lower 32-bits != SPA_ID_INVALID, see also PW_KEY_OBJECT_SERIAL docs)
        if (SUNSHINE_USE_PIPEWIRE_OBJECT_SERIAL && (object_serial & SPA_ID_INVALID) != SPA_ID_INVALID) {
          pw_properties_setf(props, PW_KEY_TARGET_OBJECT, "%" PRIu64, object_serial);
          BOOST_LOG(debug) << "[pipewire] Connect PW stream - fd: "sv << fd << " object serial: "sv << object_serial;
          result = pw_stream_connect(stream_data.stream, PW_DIRECTION_INPUT, PW_ID_ANY, (enum pw_stream_flags)(PW_STREAM_FLAG_AUTOCONNECT | PW_STREAM_FLAG_MAP_BUFFERS), params.data(), n_params);
          if (result < 0) {
            // Unset object serial for retry with node id
            pw_properties_set(props, PW_KEY_TARGET_OBJECT, nullptr);
          }
        } else {
          result = -1;  // Mark failed so we try to connect via node id
        }
        // Connection via legacy (and deprecated) pipewire node id
        if (result < 0) {
          BOOST_LOG(debug) << "[pipewire] Connect PW stream - fd: "sv << fd << " node: "sv << node;
          result = pw_stream_connect(stream_data.stream, PW_DIRECTION_INPUT, node, (enum pw_stream_flags)(PW_STREAM_FLAG_AUTOCONNECT | PW_STREAM_FLAG_MAP_BUFFERS), params.data(), n_params);
        }
      }

      pw_thread_loop_unlock(loop);
      return result;
    }

    /**
     * @brief Close img fds.
     *
     * @param img_descriptor Image descriptor whose duplicated DMA-BUF fds are closed.
     */
    static void close_img_fds(egl::img_descriptor_t *img_descriptor) {
      for (int &fd : img_descriptor->sd.fds) {
        if (fd >= 0) {
          close(fd);
          fd = -1;
        }
      }
    }

    /**
     * @brief Copy PipeWire metadata into the Sunshine image descriptor.
     *
     * @param img_descriptor Image descriptor receiving timestamps, sequence, and damage flags.
     * @param metadata Metadata sampled at callback arrival.
     */
    static void fill_img_metadata(egl::img_descriptor_t *img_descriptor, const frame_metadata_t &metadata) {
      img_descriptor->frame_timestamp = metadata.arrival_time;
      img_descriptor->seq = metadata.seq;
      img_descriptor->pts = metadata.pts;
      img_descriptor->pw_flags = metadata.flags;
      img_descriptor->pw_damage = metadata.damage;
    }

    /**
     * @brief Populate a Sunshine image descriptor from PipeWire DMA-BUF planes.
     *
     * @param img_descriptor Image descriptor receiving duplicated fds and plane layout.
     * @param buf Raw byte buffer used for serialization.
     * @param d PipeWire listener data passed to the callback.
     */
    static void fill_img_dmabuf(egl::img_descriptor_t *img_descriptor, struct spa_buffer *buf, const stream_data_t &d) {
      img_descriptor->sd.width = d.format.info.raw.size.width;
      img_descriptor->sd.height = d.format.info.raw.size.height;
      img_descriptor->sd.modifier = d.format.info.raw.modifier;
      img_descriptor->sd.fourcc = d.drm_format;
      for (int i = 0; i < MIN(buf->n_datas, 4); i++) {
        img_descriptor->sd.fds[i] = dup(buf->datas[i].fd);
        img_descriptor->sd.pitches[i] = buf->datas[i].chunk->stride;
        img_descriptor->sd.offsets[i] = buf->datas[i].chunk->offset;
      }
    }

    /**
     * @brief Copy the latest PipeWire frame into Sunshine's image buffer.
     *
     * @param img Image or frame object to read from or populate.
     */
    void fill_img(platf::img_t *img) {
      pw_thread_loop_lock(loop);
      std::scoped_lock lock(stream_data.frame_mutex);
      auto *img_descriptor {static_cast<img_descriptor_t *>(img)};

      if (stream_data.shared && stream_data.shared->stream_dead.load()) {
        img->data = nullptr;
        close_img_fds(img_descriptor);
        pw_thread_loop_unlock(loop);
        return;
      }

      struct pw_buffer *source_buffer {nullptr};
      frame_metadata_t metadata;
      if (auto pending = stream_data.pending_dma_bufs.pop()) {
        source_buffer = pending->buffer;
        metadata = pending->metadata;
      }
      if (!source_buffer && !stream_data.frame_ready) {
        img->data = nullptr;
        pw_thread_loop_unlock(loop);
        return;
      }

      if (source_buffer) {
        struct spa_buffer *buf = source_buffer->buffer;
        img_descriptor->buffer_lease = std::make_shared<buffer_lease_t>(stream_data.release_state, source_buffer);
        if (buf->datas[0].chunk->size != 0) {
          fill_img_metadata(img_descriptor, metadata);
          fill_img_dmabuf(img_descriptor, buf, stream_data);
        }
      } else if (!stream_data.front_buffer->empty()) {
        fill_img_metadata(img_descriptor, stream_data.current_memory_metadata);
        img->data = stream_data.front_buffer->data();
        img->row_pitch = stream_data.local_stride;
        img->pixel_pitch = stream_data.format.info.raw.format == SPA_VIDEO_FORMAT_NV12 ? 1 : 4;
        img_descriptor->data_owned = false;
      }

      pw_thread_loop_unlock(loop);
    }

    /**
     * @brief Set negotiate maxframerate.
     *
     * @param negotiate_maxframerate Negotiate maxframerate.
     */
    void set_negotiate_maxframerate(bool negotiate_maxframerate) {
      negotiate_maxframerate_ = negotiate_maxframerate;
    }

    /**
     * @brief Request a bounded capture size from a Gamescope producer.
     *
     * @param width Maximum source width requested by the streaming client.
     * @param height Maximum source height requested by the streaming client.
     */
    void set_gamescope_requested_size(const uint32_t width, const uint32_t height) {
      gamescope_requested_size_ = SPA_RECTANGLE(width, height);
    }

  private:
    struct pw_thread_loop *loop;
    std::shared_ptr<buffer_release_state_t> release_state;  ///< State retained by outstanding DMA-BUF leases.
    struct pw_context *context;
    struct pw_core *core;
    struct spa_hook core_listener;
    struct stream_data_t stream_data;
    int fd;
    uint32_t node;
    uint64_t object_serial;
    bool negotiate_maxframerate_ = true;
    std::optional<spa_rectangle> gamescope_requested_size_;  ///< Optional Gamescope-private source-size request.

    struct spa_pod *build_format_parameter(struct spa_pod_builder *b, uint32_t width, uint32_t height, uint32_t refresh_numerator, uint32_t refresh_denominator, int32_t format, const uint64_t *modifiers, int n_modifiers) {
      struct spa_pod_frame object_frame;
      struct spa_pod_frame modifier_frame;
      std::array<struct spa_rectangle, 3> sizes;
      const auto max_framerate_range {pipewire_capture::max_framerate_range(refresh_numerator, refresh_denominator)};
      const struct spa_fraction variable_framerate {SPA_FRACTION(0, 1)};
      std::array<struct spa_fraction, 3> max_framerates {
        SPA_FRACTION(max_framerate_range.preferred.numerator, max_framerate_range.preferred.denominator),
        SPA_FRACTION(max_framerate_range.minimum.numerator, max_framerate_range.minimum.denominator),
        SPA_FRACTION(max_framerate_range.maximum.numerator, max_framerate_range.maximum.denominator),
      };

      if (!gamescope_requested_size_) {
        max_framerates = {SPA_FRACTION(refresh_numerator, refresh_denominator), SPA_FRACTION(0, 1), SPA_FRACTION(1000, 1)};
      }

      sizes[0] = SPA_RECTANGLE(width, height);  // Preferred
      sizes[1] = SPA_RECTANGLE(1, 1);
      sizes[2] = SPA_RECTANGLE(8192, 4096);

      spa_pod_builder_push_object(b, &object_frame, SPA_TYPE_OBJECT_Format, SPA_PARAM_EnumFormat);
      spa_pod_builder_add(b, SPA_FORMAT_mediaType, SPA_POD_Id(SPA_MEDIA_TYPE_video), 0);
      spa_pod_builder_add(b, SPA_FORMAT_mediaSubtype, SPA_POD_Id(SPA_MEDIA_SUBTYPE_raw), 0);
      spa_pod_builder_add(b, SPA_FORMAT_VIDEO_format, SPA_POD_Id(format), 0);
      spa_pod_builder_add(b, SPA_FORMAT_VIDEO_size, SPA_POD_CHOICE_RANGE_Rectangle(&sizes[0], &sizes[1], &sizes[2]), 0);
      const auto &preferred_rate = !gamescope_requested_size_ && !negotiate_maxframerate_ ? max_framerates[0] : variable_framerate;
      spa_pod_builder_add(b, SPA_FORMAT_VIDEO_framerate, SPA_POD_Fraction(&preferred_rate), 0);
      if (gamescope_requested_size_) {
        spa_pod_builder_add(b, SPA_FORMAT_VIDEO_GAMESCOPE_REQUESTED_SIZE, SPA_POD_Rectangle(&*gamescope_requested_size_), 0);
      }
      if (negotiate_maxframerate_) {
        spa_pod_builder_add(b, SPA_FORMAT_VIDEO_maxFramerate, SPA_POD_CHOICE_RANGE_Fraction(&max_framerates[0], &max_framerates[1], &max_framerates[2]), 0);
      }

      if (format == SPA_VIDEO_FORMAT_xBGR_210LE) {
        spa_pod_builder_add(b, SPA_FORMAT_VIDEO_colorPrimaries, SPA_POD_Id(SPA_VIDEO_COLOR_PRIMARIES_BT2020), 0);
        spa_pod_builder_add(b, SPA_FORMAT_VIDEO_transferFunction, SPA_POD_Id(SPA_VIDEO_TRANSFER_SMPTE2084), 0);
      }

      if (n_modifiers) {
        spa_pod_builder_prop(b, SPA_FORMAT_VIDEO_modifier, SPA_POD_PROP_FLAG_MANDATORY | SPA_POD_PROP_FLAG_DONT_FIXATE);
        spa_pod_builder_push_choice(b, &modifier_frame, SPA_CHOICE_Enum, 0);

        // Preferred value, we pick the first modifier be the preferred one
        spa_pod_builder_long(b, modifiers[0]);
        for (uint32_t i = 0; i < n_modifiers; i++) {
          spa_pod_builder_long(b, modifiers[i]);
        }

        spa_pod_builder_pop(b, &modifier_frame);
      }

      return static_cast<struct spa_pod *>(spa_pod_builder_pop(b, &object_frame));
    }

    static void on_core_info_cb([[maybe_unused]] void *user_data, const struct pw_core_info *pw_info) {
      BOOST_LOG(info) << "[pipewire] Connected to pipewire version "sv << pw_info->version;
    }

    static void on_core_error_cb([[maybe_unused]] void *user_data, const uint32_t id, const int seq, [[maybe_unused]] int res, const char *message) {
      BOOST_LOG(info) << "[pipewire] Pipewire Error, id:"sv << id << " seq:"sv << seq << " message: "sv << message;
    }

    constexpr static const struct pw_core_events core_events = {
      .version = PW_VERSION_CORE_EVENTS,
      .info = on_core_info_cb,
      .error = on_core_error_cb,
    };

    static void on_stream_state_changed(void *user_data, enum pw_stream_state old, enum pw_stream_state state, const char *err_msg) {
      if (err_msg != nullptr) {
        BOOST_LOG(info) << "[pipewire] PipeWire stream error '" << err_msg << "' on state: " << pw_stream_state_as_string(old)
                        << " -> " << pw_stream_state_as_string(state);
      } else {
        BOOST_LOG(info) << "[pipewire] PipeWire stream state: " << pw_stream_state_as_string(old)
                        << " -> " << pw_stream_state_as_string(state);
      }

      auto *d = static_cast<stream_data_t *>(user_data);

      switch (state) {
        case PW_STREAM_STATE_PAUSED:
          if (d->shared && old == PW_STREAM_STATE_STREAMING) {
            {
              std::scoped_lock lock(d->frame_mutex);
              d->frame_ready = false;
              d->pending_dma_bufs.drain([&](const pending_buffer_t &pending) {
                pw_stream_queue_buffer(d->stream, pending.buffer);
              });
              d->shared->stream_dead.store(true);
              d->shared->current_state = state;
              d->shared->previous_state = old;
              d->shared->err_msg = "";
            }
            d->release_state->deactivate();
            d->frame_cv.notify_all();
          }
          break;
        case PW_STREAM_STATE_ERROR:
          if (d->shared) {
            std::scoped_lock lock(d->frame_mutex);
            d->shared->current_state = state;
            d->shared->previous_state = old;
            d->shared->err_msg = err_msg ? std::string(err_msg) : std::string {};
          }
          [[fallthrough]];
        case PW_STREAM_STATE_UNCONNECTED:
          if (d->shared) {
            {
              std::scoped_lock lock(d->frame_mutex);
              d->frame_ready = false;
              d->pending_dma_bufs.clear();
            }
            d->release_state->deactivate();
            d->shared->stream_dead.store(true);
            d->frame_cv.notify_all();
          }
          break;
        default:
          break;
      }
    }

    /**
     * @brief Count one callback buffer and classify its producer metadata.
     *
     * @param d PipeWire stream state retaining the preceding valid PTS.
     * @param buffer Buffer whose header and damage metadata are inspected.
     */
    static frame_metadata_t record_buffer_metadata(stream_data_t *d, struct spa_buffer *buffer) {
      frame_metadata_t metadata {
        .arrival_time = std::chrono::steady_clock::now(),
      };
      const auto *header {static_cast<struct spa_meta_header *>(
        spa_buffer_find_meta_data(buffer, SPA_META_Header, sizeof(struct spa_meta_header))
      )};
      const bool valid_pts {header && header->pts != SPA_TIME_INVALID};
      const bool redundant_pts {valid_pts && d->last_received_pts && header->pts == *d->last_received_pts};
      if (header) {
        metadata.seq = header->seq;
      }
      if (valid_pts) {
        metadata.pts = header->pts;
        d->last_received_pts = header->pts;
      }

      if (buffer->n_datas > 0) {
        metadata.flags = buffer->datas[0].chunk->flags;
      }

      const auto *damage {static_cast<struct spa_meta_region *>(
        spa_buffer_find_meta_data(buffer, SPA_META_VideoDamage, sizeof(struct spa_meta_region))
      )};
      const bool no_damage {damage && (damage->region.size.width == 0 || damage->region.size.height == 0)};
      metadata.damage = damage ? std::optional<bool> {!no_damage} : std::nullopt;
      video::record_pipewire_buffer(redundant_pts, no_damage);
      return metadata;
    }

    static void on_process(void *user_data) {
      const auto d = static_cast<struct stream_data_t *>(user_data);
      struct pw_buffer *memory_buffer {nullptr};
      frame_metadata_t memory_metadata;
      bool frame_available {false};

      // Retain only the newest unconsumed DMA-BUF. Streaming input feedback is
      // more useful than preserving an obsolete compositor state, and every
      // superseded PipeWire buffer is returned immediately to the producer.
      while (struct pw_buffer *aux = pw_stream_dequeue_buffer(d->stream)) {
        if (!d->first_buffer_logged && aux->buffer->n_datas > 0) {
          const auto &data {aux->buffer->datas[0]};
          BOOST_LOG(info) << "PIPEWIRE_FIRST_BUFFER type=" << data.type
                          << " fd=" << data.fd
                          << " size=" << data.chunk->size
                          << " stride=" << data.chunk->stride
                          << " offset=" << data.chunk->offset
                          << " flags=" << data.chunk->flags
                          << " planes=" << aux->buffer->n_datas;
          d->first_buffer_logged = true;
        }
        auto metadata {record_buffer_metadata(d, aux->buffer)};
        if (aux->buffer->datas[0].type == SPA_DATA_DmaBuf) {
          std::scoped_lock lock {d->frame_mutex};
          d->pending_dma_bufs.drain([&](const pending_buffer_t &replaced) {
            video::record_pipewire_buffer_replaced();
            pw_stream_queue_buffer(d->stream, replaced.buffer);
          });
          if (!d->pending_dma_bufs.push({aux, metadata})) {
            video::record_pipewire_queue_overflow();
            pw_stream_queue_buffer(d->stream, aux);
          } else {
            frame_available = true;
          }
          continue;
        }
        if (memory_buffer) {
          video::record_pipewire_queue_overflow();
          pw_stream_queue_buffer(d->stream, memory_buffer);
        }
        memory_buffer = aux;
        memory_metadata = metadata;
      }

      if (memory_buffer && memory_buffer->buffer->datas[0].data != nullptr) {
        size_t size = memory_buffer->buffer->datas[0].chunk->size;

        // Perform the copy to the BACK buffer while NOT holding the lock
        if (d->back_buffer->size() < size) {
          d->back_buffer->resize(size);
        }
        std::memcpy(d->back_buffer->data(), memory_buffer->buffer->datas[0].data, size);

        {
          // Lock only for the pointer swap and state update
          std::scoped_lock lock(d->frame_mutex);
          if (d->frame_ready) {
            video::record_pipewire_buffer_replaced();
          }
          std::swap(d->front_buffer, d->back_buffer);

          d->local_stride = memory_buffer->buffer->datas[0].chunk->stride;
          d->current_memory_metadata = memory_metadata;
          d->frame_ready = true;
          frame_available = true;
        }

        // Release the PW buffer immediately after copy
        pw_stream_queue_buffer(d->stream, memory_buffer);
      }

      if (frame_available) {
        d->frame_cv.notify_one();
      }
    }

    static void on_param_changed(void *user_data, uint32_t id, const struct spa_pod *param) {
      const auto d = static_cast<struct stream_data_t *>(user_data);

      {
        std::scoped_lock lock {d->frame_mutex};
        d->pending_dma_bufs.drain([&](const pending_buffer_t &pending) {
          pw_stream_queue_buffer(d->stream, pending.buffer);
        });
      }

      if (param == nullptr || id != SPA_PARAM_Format) {
        return;
      }
      if (spa_format_parse(param, &d->format.media_type, &d->format.media_subtype) < 0) {
        return;
      }
      if (d->format.media_type != SPA_MEDIA_TYPE_video || d->format.media_subtype != SPA_MEDIA_SUBTYPE_raw) {
        return;
      }
      if (spa_format_video_raw_parse(param, &d->format.info.raw) < 0) {
        return;
      }

      BOOST_LOG(info) << "[pipewire] Video format: "sv << d->format.info.raw.format;
      BOOST_LOG(info) << "[pipewire] Size: "sv << d->format.info.raw.size.width << "x"sv << d->format.info.raw.size.height;
      BOOST_LOG(info) << "[pipewire] Color primaries: "sv << d->format.info.raw.color_primaries;
      BOOST_LOG(info) << "[pipewire] Transfer function: "sv << d->format.info.raw.transfer_function;
      if (d->format.info.raw.max_framerate.num == 0 && d->format.info.raw.max_framerate.denom == 1) {
        BOOST_LOG(info) << "[pipewire] Compositor negotiated frame rate: 0/1 (variable rate capture)"sv;
      } else {
        BOOST_LOG(info) << "[pipewire] Compositor negotiated frame rate: "sv
                        << d->format.info.raw.framerate.num << "/"sv << d->format.info.raw.framerate.denom
                        << ", max: "sv << d->format.info.raw.max_framerate.num << "/"sv << d->format.info.raw.max_framerate.denom;
      }
      video::record_pipewire_negotiated_frame_rate(
        d->format.info.raw.framerate.num,
        d->format.info.raw.framerate.denom,
        d->format.info.raw.max_framerate.num,
        d->format.info.raw.max_framerate.denom
      );

      int physical_w = d->format.info.raw.size.width;
      int physical_h = d->format.info.raw.size.height;

      if (d->shared) {
        int old_w = d->shared->negotiated_width.load();
        int old_h = d->shared->negotiated_height.load();
        int old_color_primaries = d->shared->color_primaries.load();
        int old_transfer_function = d->shared->transfer_function.load();

        if (physical_w != old_w || physical_h != old_h) {
          d->shared->negotiated_width.store(physical_w);
          d->shared->negotiated_height.store(physical_h);
        }
        d->shared->pixel_format.store(d->format.info.raw.format);

        if (d->format.info.raw.color_primaries != old_color_primaries || d->format.info.raw.transfer_function != old_transfer_function) {
          d->shared->color_primaries.store(d->format.info.raw.color_primaries);
          d->shared->transfer_function.store(d->format.info.raw.transfer_function);
        }
      }

      uint64_t drm_format = 0;
      for (const auto &fmt : format_map) {
        if (fmt.pw_format == d->format.info.raw.format) {
          drm_format = fmt.fourcc;
        }
      }
      d->drm_format = drm_format;

      uint32_t buffer_types = 0;
      if (spa_pod_find_prop(param, nullptr, SPA_FORMAT_VIDEO_modifier) != nullptr && d->drm_format) {
        BOOST_LOG(info) << "[pipewire] using DMA-BUF buffers"sv;
        buffer_types |= 1 << SPA_DATA_DmaBuf;
      } else {
        BOOST_LOG(info) << "[pipewire] using memory buffers"sv;
        buffer_types |= 1 << SPA_DATA_MemPtr;
      }

      // Ack the buffer type and metadata
      std::array<uint8_t, SPA_POD_BUFFER_SIZE> buffer;
      std::array<const struct spa_pod *, 3> params;
      int n_params = 0;
      struct spa_pod_builder pod_builder = SPA_POD_BUILDER_INIT(buffer.data(), buffer.size());
      auto buffer_param = static_cast<const struct spa_pod *>(spa_pod_builder_add_object(&pod_builder, SPA_TYPE_OBJECT_ParamBuffers, SPA_PARAM_Buffers, SPA_PARAM_BUFFERS_dataType, SPA_POD_Int(buffer_types)));
      params[n_params] = buffer_param;
      n_params++;
      auto meta_param = static_cast<const struct spa_pod *>(spa_pod_builder_add_object(&pod_builder, SPA_TYPE_OBJECT_ParamMeta, SPA_PARAM_Meta, SPA_PARAM_META_type, SPA_POD_Id(SPA_META_Header), SPA_PARAM_META_size, SPA_POD_Int(sizeof(struct spa_meta_header))));
      params[n_params] = meta_param;
      n_params++;
      int videoDamageRegionCount = 16;
      auto damage_param = static_cast<const struct spa_pod *>(spa_pod_builder_add_object(&pod_builder, SPA_TYPE_OBJECT_ParamMeta, SPA_PARAM_Meta, SPA_PARAM_META_type, SPA_POD_Id(SPA_META_VideoDamage), SPA_PARAM_META_size, SPA_POD_CHOICE_RANGE_Int(sizeof(struct spa_meta_region) * videoDamageRegionCount, sizeof(struct spa_meta_region) * 1, sizeof(struct spa_meta_region) * videoDamageRegionCount)));
      params[n_params] = damage_param;
      n_params++;

      pw_stream_update_params(d->stream, params.data(), n_params);
    }

    constexpr static const struct pw_stream_events stream_events = {
      .version = PW_VERSION_STREAM_EVENTS,
      .state_changed = on_stream_state_changed,
      .param_changed = on_param_changed,
      .process = on_process,
    };
  };

  /**
   * @brief Display capture backend that consumes frames from a PipeWire stream.
   */
  class pipewire_display_t: public platf::display_t {
  public:
    /**
     * @brief Construct a PipeWire display with an explicit GPU capability source.
     *
     * @param dmabuf_device Endpoint used to query importable DMA-BUF formats.
     */
    explicit pipewire_display_t(pipewire_capture::dmabuf_device_t dmabuf_device = pipewire_capture::desktop_dmabuf_device()):
        dmabuf_device_ {std::move(dmabuf_device)} {}

    /**
     * @brief Initialize pipewire and check hwdevice type.
     *
     * @param hwdevice_type Hardware device type requested for capture or encode.
     * @return True when PipeWire is initialized and the hardware device type is supported.
     */
    static bool init_pipewire_and_check_hwdevice_type(platf::mem_type_e hwdevice_type) {
      // Initialize pipewire to load necessary modules
      pw_init(nullptr, nullptr);

      // Check if we have a matching hwdevice_type
      switch (hwdevice_type) {
        using enum platf::mem_type_e;
        case system:
        case vaapi:
        case cuda:
        case vulkan:
          return true;
        default:
          return false;
      }
    }

    /**
     *  @brief Configure the pipewire stream
     *  @param display_name provide a stream for this display_name
     *  @param out_pipewire_fd set to the pipewire fd for the stream during function call (or -1 for using the local context)
     *  @param out_pipewire_node set to the pipewire node of the stream during function call (or PW_ID_ANY to refer to object_serial)
     *  @param out_pipewire_objectserial set the pipewire object serial of the stream during function call
     *  @returns 0 if the stream successfully configured
     */
    virtual int configure_stream(const std::string &display_name, int &out_pipewire_fd, uint32_t &out_pipewire_node, uint64_t &out_pipewire_objectserial) = 0;

    /**
     *  @brief Verify and update display parameters for logical dimensions, desktop dimensions and logical desktop dimensions (default is adapted from wlgrab)
     */
    virtual void verify_and_update_display_parameters() {
      // Query outputs directly using wayland wl::monitors()
      if (logical_height <= 0 || logical_width <= 0 || env_logical_height <= 0 || env_logical_width <= 0 || env_height <= 0 || env_width <= 0) {
        int desktop_width = 0;
        int desktop_height = 0;
        int desktop_logical_width = 0;
        int desktop_logical_height = 0;
        for (const auto &monitor : wl::monitors()) {
          BOOST_LOG(debug) << "[pipewire] Found output: '"sv << monitor->name << "' offset: "sv << monitor->viewport.offset_x << 'x' << monitor->viewport.offset_y << " resolution: "sv << monitor->viewport.width << 'x' << monitor->viewport.height << " logical resolution: "sv << monitor->viewport.logical_width << 'x' << monitor->viewport.logical_height;
          // If logical_width and logical_height are not valid try to update them to correct values by matching to monitor
          // position/dimension or position/logical dimensions here since we're iterating for maximum environment size anyway
          if ((logical_width <= 0 || logical_height <= 0) && monitor->viewport.offset_x == offset_x && monitor->viewport.offset_y == offset_y && ((monitor->viewport.width == width && monitor->viewport.height == height) || (monitor->viewport.logical_width == width && monitor->viewport.logical_height == height))) {
            this->logical_width = monitor->viewport.logical_width;
            this->logical_height = monitor->viewport.logical_height;
            BOOST_LOG(debug) << "[pipewire] Set logical resolution: "sv << logical_width << 'x' << logical_height;
          }
          // Update desktop dimensions to setup maximum environment size over all screens
          desktop_width = std::max(desktop_width, monitor->viewport.offset_x + monitor->viewport.width);
          desktop_height = std::max(desktop_height, monitor->viewport.offset_y + monitor->viewport.height);
          // Update desktop logical dimensions to setup maximum logical environment size over all screens
          desktop_logical_width = std::max(desktop_logical_width, monitor->viewport.offset_x + monitor->viewport.logical_width);
          desktop_logical_height = std::max(desktop_logical_height, monitor->viewport.offset_y + monitor->viewport.logical_height);
        }
        if (env_height <= 0 || env_width <= 0) {
          this->env_width = desktop_width;
          this->env_height = desktop_height;
          BOOST_LOG(debug) << "[pipewire] Set desktop resolution: "sv << env_width << 'x' << env_height;
        }
        if (env_logical_height <= 0 || env_logical_width <= 0) {
          this->env_logical_width = desktop_logical_width;
          this->env_logical_height = desktop_logical_height;
          BOOST_LOG(debug) << "[pipewire] Set desktop logical resolution: "sv << env_logical_width << 'x' << env_logical_height;
        }
      }
    }

    /**
     * @brief Report whether the verified producer already supplies bounded frame pacing.
     * @return True for the Gamescope source; desktop capture negotiates its own pacing.
     */
    virtual bool source_controls_pacing() const {
      return false;
    }

    /**
     * @brief Check whether encoder probing requires a live producer stream.
     *
     * Desktop portal and KWin capture need live negotiation to discover their
     * dimensions. Sources with independently verified dimensions and GPU
     * identity may override this to preserve an edge-triggered initial frame.
     *
     * @return True when encoder probes must connect the PipeWire stream.
     */
    virtual bool live_stream_required_for_encoder_probe() const {
      return true;
    }

    /**
     * @brief Initialize the PipeWire display backend for a selected stream.
     *
     * @param hwdevice_type Hardware device type requested for capture or encode.
     * @param display_name Display name.
     * @param config Configuration values to apply.
     * @return 0 on success; nonzero or negative platform status on failure.
     */
    int init(platf::mem_type_e hwdevice_type, const std::string &display_name, const ::video::config_t &config) {
      // calculate frame interval we should capture at
      delay = ::video::capture_frame_interval(config);
      const auto kwin_version = get_running_kwin_version();
      const bool variable_desktop_rate = !source_controls_pacing() &&
                                         (kwin_version.size() < 3 || kwin_version[0] == 5 ||
                                          (kwin_version[0] == 6 && (kwin_version[1] < 7 || (kwin_version[1] == 7 && kwin_version[2] < 80))));
      const AVRational fps = variable_desktop_rate ? AVRational {0, 1} : ::video::framerate_to_rational(config);
      framerate_numerator = fps.num;
      framerate_denominator = fps.den;
      if (fps.den != 1) {
        BOOST_LOG(info) << "[pipewire] Requested frame rate: "sv << fps.num << "/"sv << fps.den << ", approx. "sv << av_q2d(fps) << " fps"sv;
      } else if (fps.num == 0 && fps.den == 1) {
        BOOST_LOG(info) << "[pipewire] Requested variable frame rate (Sunshine pacing required: "sv << std::chrono::duration<double, std::milli>(delay).count() << "ms)"sv;
      } else {
        BOOST_LOG(info) << "[pipewire] Requested frame rate: "sv << fps.num << "fps"sv;
      }
      mem_type = hwdevice_type;

      int pipewire_fd = -1;
      auto pipewire_node = PW_ID_ANY;  // Default for invalid stream from pipewire docs
      uint64_t pipewire_object_serial = SPA_ID_INVALID;  // Default for invalid stream from pipewire docs for PW_KEY_OBJECT_SERIAL
      // Fetch stream info
      const int configure_status {configure_stream(display_name, pipewire_fd, pipewire_node, pipewire_object_serial)};
      if (configure_status < 0 || (pipewire_node == PW_ID_ANY && (pipewire_object_serial & SPA_ID_INVALID) == SPA_ID_INVALID)) {
        if (pipewire_fd >= 0) {
          close(pipewire_fd);
        }
        BOOST_LOG(error) << "[pipewire] Could not find display with name: '"sv << display_name << "'";
        return -1;
      }
      if (get_dmabuf_modifiers() < 0) {
        if (pipewire_fd >= 0) {
          close(pipewire_fd);
        }
        return -1;
      }
      BOOST_LOG(info) << "[pipewire] Streaming display '"sv << display_name << "' offset: "sv << offset_x << "x"sv << offset_y << " resolution: "sv << width << "x"sv << height;

      // Verify or update display parameters for streaming to ensure absolute touch inputs work as expected
      verify_and_update_display_parameters();

      if (!shared_state) {
        shared_state = std::make_shared<shared_state_t>();
      } else {
        shared_state->stream_dead.store(false);
        shared_state->negotiated_width.store(0);
        shared_state->negotiated_height.store(0);
        shared_state->pixel_format.store(SPA_VIDEO_FORMAT_UNKNOWN);
        shared_state->color_primaries.store(0);
        shared_state->transfer_function.store(0);
      }

      if (pipewire.init(pipewire_fd, pipewire_node, pipewire_object_serial, shared_state) < 0) {
        BOOST_LOG(error) << "[pipewire] Failed to init pipewire. pipewire_t::init() failed.";
        return -1;
      }

      if (!pipewire_capture::should_start_stream_during_initialization(::video::encoder_probe_in_progress(), live_stream_required_for_encoder_probe())) {
        BOOST_LOG(info) << "PIPEWIRE_STREAM_DEFERRED reason=encoder_probe"sv;
        return 0;
      }

      // Start PipeWire now so format negotiation can proceed before capture start
      if (pipewire.ensure_stream(mem_type, width, height, fps.num, fps.den, dmabuf_infos.data(), n_dmabuf_infos, display_is_nvidia) < 0) {
        BOOST_LOG(error) << "[pipewire] Failed to ensure pipewire stream. pipewire_t::init() failed.";
        return -1;
      }

      // Wait for pipewire negotiation to finish so we have the proper negotiated dimensions
      int timeout_ms = 1500;
      int negotiated_w = 0;
      int negotiated_h = 0;
      while (timeout_ms > 0) {
        negotiated_w = shared_state->negotiated_width.load();
        negotiated_h = shared_state->negotiated_height.load();
        const auto negotiation_state {pipewire_capture::negotiation_state(shared_state->stream_dead.load(), negotiated_w, negotiated_h)};
        if (negotiation_state != pipewire_capture::negotiation_state_e::pending) {
          break;
        }
        std::this_thread::sleep_for(std::chrono::milliseconds(10));
        timeout_ms -= 10;
      }
      if (pipewire_capture::negotiation_state(shared_state->stream_dead.load(), negotiated_w, negotiated_h) == pipewire_capture::negotiation_state_e::failed) {
        BOOST_LOG(error) << "[pipewire] Format negotiation failed before the first frame; refusing to start a dummy-only video stream."sv;
        return -1;
      }
      // Set width and height to the values negotiated by pipewire
      if (negotiated_w > 0 && negotiated_h > 0 && (negotiated_w != width || negotiated_h != height)) {
        width = negotiated_w;
        height = negotiated_h;
        BOOST_LOG(info) << "[pipewire] Using negotiated Resolution: "sv << width << "x" << height;

        // Reset and update display parameters for negotiated resolution
        env_width = 0;
        env_height = 0;
        logical_height = 0;
        logical_width = 0;
        env_logical_height = 0;
        env_logical_width = 0;
        verify_and_update_display_parameters();
      }

      return 0;
    }

    /**
     * @brief Capture a display frame into the provided image object.
     *
     * @param pull_free_image_cb Callback that provides an available image buffer.
     * @param img_out Captured PipeWire image returned to the streaming pipeline.
     * @param timeout Maximum time to wait for the operation.
     * @param show_cursor Show cursor.
     * @return Capture status reported to the streaming pipeline.
     * @note An idle image lease is released before waiting so a finite
     *       PipeWire producer pool cannot deadlock after all buffers circulate.
     */
    platf::capture_e snapshot(const pull_free_image_cb_t &pull_free_image_cb, std::shared_ptr<platf::img_t> &img_out, std::chrono::milliseconds timeout, bool show_cursor) {
      // FIXME: show_cursor is ignored
      auto deadline = std::chrono::steady_clock::now() + timeout;
      int retries = 0;

      while (std::chrono::steady_clock::now() < deadline) {
        // Reusing an idle image releases its previous PipeWire buffer. Do this
        // before waiting for another callback: a finite producer pool can have
        // every buffer leased by idle images, in which case waiting first would
        // deadlock the producer and consumer after the initial pool is drained.
        if (!pull_free_image_cb(img_out)) {
          return platf::capture_e::interrupted;
        }
        auto *img_pipewire = static_cast<img_descriptor_t *>(img_out.get());
        img_pipewire->reset();

        if (!wait_for_frame(deadline)) {
          if (sequence == 0 && !first_frame_timeout_logged_) {
            // An owned Gamescope commonly publishes its first real buffer a
            // few seconds after the PipeWire node itself becomes visible.
            // This individual capture deadline is therefore lifecycle
            // evidence, not a terminal capture failure.
            BOOST_LOG(info) << "PIPEWIRE_FIRST_FRAME_PENDING reason=no_producer_buffer"sv;
            first_frame_timeout_logged_ = true;
          }
          return platf::capture_e::timeout;
        }

        pipewire.fill_img(img_pipewire);

        // Check if we got valid data (either DMA-BUF fd or memory pointer), then filter duplicates
        if ((img_pipewire->sd.fds[0] >= 0 || img_pipewire->data != nullptr) && !is_buffer_redundant(img_pipewire)) {
          // Update frame metadata
          update_metadata(img_pipewire, retries);
          return platf::capture_e::ok;
        }

        // Rejected buffers are never consumed by conversion. Return their
        // lease now instead of waiting for a later image-pool reuse.
        img_pipewire->reset();
        img_pipewire->data = nullptr;

        // No valid frame yet, or it was a duplicate
        retries++;
      }
      return platf::capture_e::timeout;
    }

    /**
     * @brief Allocate an image buffer compatible with this display backend.
     *
     * @return Allocated img object, or null when unavailable.
     */
    std::shared_ptr<platf::img_t> alloc_img() override {
      // Note: this img_t type is also used for memory buffers
      auto img = std::make_shared<img_descriptor_t>();

      img->width = width;
      img->height = height;
      img->pixel_pitch = 4;
      img->row_pitch = img->pixel_pitch * width;
      img->sequence = 0;
      img->serial = std::numeric_limits<decltype(img->serial)>::max();
      img->data = nullptr;
      img->data_owned = false;
      std::fill_n(img->sd.fds, 4, -1);

      return img;
    }

    /**
     * @brief Check stream dead.
     *
     * @param out_status Out status.
     * @return True when the PipeWire stream can no longer produce frames.
     */
    virtual bool check_stream_dead(platf::capture_e &out_status) {
      return false;  // Return to default stream dead handling.
    }

    /**
     * @brief Allow a specialized source to fail closed after a frame timeout.
     *
     * @param frame_received Whether this capture consumer has received a frame.
     * @param out_status Receives the terminal capture status.
     * @return True when the timeout must terminate capture.
     */
    virtual bool check_frame_timeout(const bool frame_received, platf::capture_e &out_status) {
      return false;
    }

    platf::capture_e capture(const push_captured_image_cb_t &push_captured_image_cb, const pull_free_image_cb_t &pull_free_image_cb, bool *cursor) override {
      if (pipewire.ensure_stream(mem_type, width, height, framerate_numerator, framerate_denominator, dmabuf_infos.data(), n_dmabuf_infos, display_is_nvidia) < 0) {
        BOOST_LOG(error) << "[pipewire] Failed to ensure pipewire stream. capture() failed with error.";
        return platf::capture_e::error;
      }
      const auto source_wait {std::max(1ms, std::chrono::duration_cast<std::chrono::milliseconds>(delay))};

      // Check if pacing is required
      const bool pacing_required = !source_controls_pacing() && pipewire.is_pacing_required(AVRational {static_cast<int>(framerate_numerator), static_cast<int>(framerate_denominator)}, delay);

      auto next_frame = std::chrono::steady_clock::now();
      sleep_overshoot_logger.reset();
      while (true) {
        // Check if PipeWire signaled a dead stream
        if (shared_state->stream_dead.exchange(false)) {
          // Additional custom error-handling for subclasses on stream dead event
          if (platf::capture_e status; check_stream_dead(status)) {
            return status;
          }
          // Re-init the capture if the stream is dead for any other reason
          BOOST_LOG(warning) << "[pipewire] PipeWire stream disconnected. Forcing session reset."sv;
          return platf::capture_e::reinit;
        }

        // Gamescope already bounds producer pacing. Desktop capture may need
        // pacing when a compositor negotiates a variable or excessive rate.
        if (pacing_required) {
          platf::handle_pacing(next_frame, delay, sleep_overshoot_logger);
        }
        std::shared_ptr<platf::img_t> img_out;
        switch (const auto status = snapshot(pull_free_image_cb, img_out, source_wait, *cursor)) {
          case platf::capture_e::reinit:
          case platf::capture_e::error:
          case platf::capture_e::interrupted:
            pipewire.frame_cv().notify_all();
            return status;
          case platf::capture_e::timeout:
            if (platf::capture_e timeout_status; check_frame_timeout(sequence > 0, timeout_status)) {
              pipewire.frame_cv().notify_all();
              return timeout_status;
            }
            if (!pull_free_image_cb(img_out)) {
              // Detect if shutdown is pending
              BOOST_LOG(debug) << "[pipewire] PipeWire: timeout -> shutdown pending -> interrupt nudge";
              pipewire.frame_cv().notify_all();
              return platf::capture_e::interrupted;
            }
            if (!push_captured_image_cb(std::move(img_out), false)) {
              BOOST_LOG(debug) << "[pipewire] PipeWire: timeout -> !push_captured_image_cb -> ok";
              return platf::capture_e::ok;
            }
            break;
          case platf::capture_e::ok:
            steamos_virtual_session::mark_captured_frame();
            if (!push_captured_image_cb(std::move(img_out), true)) {
              BOOST_LOG(debug) << "[pipewire] PipeWire: ok -> !push_captured_image_cb -> ok";
              return platf::capture_e::ok;
            }
            break;
          default:
            BOOST_LOG(error) << "[pipewire] Unrecognized capture status ["sv << std::to_underlying(status) << ']';
            return status;
        }
      }

      return platf::capture_e::ok;
    }

    /**
     * @brief Create AVCodec encode device.
     *
     * @param pix_fmt Sunshine pixel format to convert or allocate for.
     * @return Constructed AVCodec encode device object.
     */
    std::unique_ptr<platf::avcodec_encode_device_t> make_avcodec_encode_device(platf::pix_fmt_e pix_fmt) override {
#ifdef SUNSHINE_BUILD_VAAPI
      if (mem_type == platf::mem_type_e::vaapi) {
        return va::make_avcodec_encode_device(width, height, n_dmabuf_infos > 0);
      }
#endif

#ifdef SUNSHINE_BUILD_VULKAN
      if (mem_type == platf::mem_type_e::vulkan && n_dmabuf_infos > 0) {
        return vk::make_avcodec_encode_device_vram(width, height, 0, 0);
      }
#endif

#ifdef SUNSHINE_BUILD_CUDA
      if (mem_type == platf::mem_type_e::cuda) {
        if (display_is_nvidia && n_dmabuf_infos > 0) {
          // Display GPU is NVIDIA - can use DMA-BUF directly
          return cuda::make_avcodec_gl_encode_device(width, height, 0, 0);
        } else {
          // Hybrid system (Intel display + NVIDIA encode) - use memory buffer path
          // DMA-BUFs from Intel GPU cannot be imported into CUDA
          return cuda::make_avcodec_encode_device(width, height, false);
        }
      }
#endif

      return std::make_unique<platf::avcodec_encode_device_t>();
    }

    /**
     * @brief Populate a fallback image when real capture data is unavailable.
     *
     * @param img Image or frame object to read from or populate.
     * @return Capture status reported to the streaming pipeline.
     */
    int dummy_img(platf::img_t *img) override {
      // Software encoders convert the dummy image immediately; provide a valid
      // (black) buffer instead of leaving img->data null, which makes sws fail
      // with EINVAL. The buffer is new[]-allocated and marked as owned so the
      // destructor releases it.
      if (img->data == nullptr) {
        const auto w = img->width;
        const auto h = img->height;
        if (w > 0 && h > 0) {
          img->data = new uint8_t[static_cast<size_t>(w) * h * 4]();  // NOSONAR(cpp:S5025) - buffer is owned by the image and freed by img_descriptor_t's destructor
          static_cast<img_descriptor_t *>(img)->data_owned = true;
          img->row_pitch = w * 4;
          img->pixel_pitch = 4;
        }
      }
      return 0;
    }

    /**
     * @brief Report whether the active display mode is HDR.
     *
     * @return True when the active display mode is HDR.
     */
    bool is_hdr() override {
      const int pixel_format = shared_state->pixel_format.load();
      int color_primaries = shared_state->color_primaries.load();
      int transfer_function = shared_state->transfer_function.load();

      if (pipewire_capture::is_hdr10_capture(
            pixel_format == SPA_VIDEO_FORMAT_xBGR_210LE,
            color_primaries == SPA_VIDEO_COLOR_PRIMARIES_BT2020,
            transfer_function == SPA_VIDEO_TRANSFER_SMPTE2084
          )) {
        return true;
      }

      return false;
    }

    /**
     * @brief Read HDR metadata for the active display mode.
     *
     * @param metadata Output structure populated with HDR metadata.
     * @return True when HDR metadata was written to the output structure.
     */
    bool get_hdr_metadata(SS_HDR_METADATA &metadata) override {
      int color_primaries = shared_state->color_primaries.load();
      int transfer_function = shared_state->transfer_function.load();

      if (color_primaries == SPA_VIDEO_COLOR_PRIMARIES_BT2020 && transfer_function == SPA_VIDEO_TRANSFER_SMPTE2084) {
        // Report Rec 2020 primaries
        metadata.displayPrimaries[0].x = 0.708f * 50000;
        metadata.displayPrimaries[0].y = 0.292f * 50000;
        metadata.displayPrimaries[1].x = 0.170f * 50000;
        metadata.displayPrimaries[1].y = 0.797f * 50000;
        metadata.displayPrimaries[2].x = 0.131f * 50000;
        metadata.displayPrimaries[2].y = 0.046f * 50000;
        metadata.whitePoint.x = 0.3127f * 50000;
        metadata.whitePoint.y = 0.3290f * 50000;

        // This is according to HDR10+ standards, should probably be based on actual data
        metadata.maxDisplayLuminance = 4000;
        metadata.minDisplayLuminance = 1;

        // These are content-specific metadata parameters that this interface doesn't give us
        metadata.maxContentLightLevel = 0;
        metadata.maxFrameAverageLightLevel = 0;
        metadata.maxFullFrameLuminance = 0;

        return true;
      }

      return false;
    }

    /**
     * Fetch the currently running KWin version (if available from its DBUS support information method)
     *
     * @return A vector with 3 elements containing KWin's major.minor.micro version or an empty vector if KWin's version could not be determined
     */
    static std::vector<int> get_running_kwin_version() {
#if !GLIB_CHECK_VERSION(2, 74, 0)
      // Compatibility for Ubuntu 22.04 (Glib 2.72)
      constexpr auto G_REGEX_DEFAULT = static_cast<GRegexCompileFlags>(0);
      constexpr auto G_REGEX_MATCH_DEFAULT = static_cast<GRegexMatchFlags>(0);
#endif
      auto conn = g_bus_get_sync(G_BUS_TYPE_SESSION, nullptr, nullptr);
      std::vector<int> result;

      if (!conn) {
        return result;
      }

      auto reply = g_dbus_connection_call_sync(
        conn,
        "org.kde.KWin",
        "/KWin",
        "org.kde.KWin",
        "supportInformation",
        nullptr,
        G_VARIANT_TYPE("(s)"),
        G_DBUS_CALL_FLAGS_NONE,
        -1,
        nullptr,
        nullptr
      );

      if (!reply) {
        g_clear_object(&conn);
        return result;
      }

      g_autofree gchar *support_info = nullptr;
      g_variant_get(reply, "(s)", &support_info);

      if (!support_info) {
        g_variant_unref(reply);
        g_clear_object(&conn);
        return result;
      }

      auto *regex = g_regex_new(
        "KWin version: ([0-9]+)\\.([0-9]+)\\.([0-9]+)",
        G_REGEX_DEFAULT,
        G_REGEX_MATCH_DEFAULT,
        nullptr
      );

      if (!regex) {
        g_variant_unref(reply);
        g_clear_object(&conn);
        return result;
      }

      GMatchInfo *match_info = nullptr;
      g_regex_match(regex, support_info, G_REGEX_MATCH_DEFAULT, &match_info);

      if (g_match_info_matches(match_info)) {
        g_autofree const gchar *major =
          g_match_info_fetch(match_info, 1);
        g_autofree const gchar *minor =
          g_match_info_fetch(match_info, 2);
        g_autofree const gchar *micro =
          g_match_info_fetch(match_info, 3);

        result.emplace_back(std::atoi(major));
        result.emplace_back(std::atoi(minor));
        result.emplace_back(std::atoi(micro));
      }

      g_match_info_free(match_info);
      g_regex_unref(regex);
      g_variant_unref(reply);
      g_clear_object(&conn);

      return result;
    }

  private:
    bool is_buffer_redundant(const egl::img_descriptor_t *img) {
      const bool corrupted {img->pw_flags && (*img->pw_flags & SPA_CHUNK_FLAG_CORRUPTED)};
      return !pipewire_capture::classify_frame(last_pts, img->pts, img->pw_damage, corrupted).unique;
    }

    void update_metadata(egl::img_descriptor_t *img, int retries) {
      last_seq = img->seq;
      last_pts = img->pts;
      img->sequence = ++sequence;
      video::record_pipewire_unique_frame(img->frame_timestamp);

      if (retries > 0) {
        BOOST_LOG(debug) << "[pipewire] Processed frame after " << retries << " redundant events."sv;
      }
    }

    bool wait_for_frame(std::chrono::steady_clock::time_point deadline) {
      std::unique_lock<std::mutex> lock(pipewire.frame_mutex());

      bool success = pipewire.frame_cv().wait_until(lock, deadline, [&] {
        return pipewire.is_frame_ready() || shared_state->stream_dead.load();
      });

      if (success) {
        pipewire.set_frame_ready(false);
        return true;
      }
      return false;
    }

    static bool pw_format_supported(const uint64_t fourcc, const std::array<EGLint, MAX_DMABUF_FORMATS> &dmabuf_formats, const int format_count) {
      for (int index {0}; index < format_count; ++index) {
        if (dmabuf_formats[index] == fourcc) {
          return true;
        }
      }
      return false;
    }

    void query_dmabuf_formats(EGLDisplay egl_display) {
      EGLint num_dmabuf_formats = 0;
      std::array<EGLint, MAX_DMABUF_FORMATS> dmabuf_formats = {0};
      if (!eglQueryDmaBufFormatsEXT(egl_display, MAX_DMABUF_FORMATS, dmabuf_formats.data(), &num_dmabuf_formats) || num_dmabuf_formats <= 0) {
        return;
      }

      if (num_dmabuf_formats > MAX_DMABUF_FORMATS) {
        BOOST_LOG(warning) << "[pipewire] Some DMA-BUF formats are being ignored"sv;
      }
      const int available_format_count {std::min(num_dmabuf_formats, MAX_DMABUF_FORMATS)};

      for (const auto &fmt : format_map) {
        if (n_dmabuf_infos >= MAX_DMABUF_FORMATS) {
          break;
        }

        if (!pw_format_supported(fmt.fourcc, dmabuf_formats, available_format_count)) {
          continue;
        }

        EGLint num_modifiers = 0;
        std::array<EGLuint64KHR, MAX_DMABUF_MODIFIERS> mods = {0};
        if (!eglQueryDmaBufModifiersEXT(egl_display, fmt.fourcc, MAX_DMABUF_MODIFIERS, mods.data(), nullptr, &num_modifiers) || num_modifiers <= 0) {
          continue;
        }

        if (num_modifiers > MAX_DMABUF_MODIFIERS) {
          BOOST_LOG(warning) << "[pipewire] Some DMA-BUF modifiers are being ignored"sv;
        }

        auto &info {dmabuf_infos[n_dmabuf_infos]};
        info.format = fmt.pw_format;
        info.modifiers.assign(mods.begin(), mods.begin() + std::min(num_modifiers, MAX_DMABUF_MODIFIERS));
        ++n_dmabuf_infos;
      }
    }

    /**
     * @brief Query DMA-BUF capabilities from the selected verified render node.
     *
     * @return Zero on success, or -1 when the GPU endpoint cannot be opened.
     */
    int get_render_node_dmabuf_modifiers() {
      file_t render_device {::open(dmabuf_device_.render_node.c_str(), O_RDWR | O_CLOEXEC | O_NOFOLLOW)};
      struct stat device_status {};
      if (render_device.el < 0 || ::fstat(render_device.el, &device_status) != 0 || !S_ISCHR(device_status.st_mode)) {
        BOOST_LOG(error) << "[pipewire] Verified DMA-BUF render node is no longer accessible: " << dmabuf_device_.render_node;
        return -1;
      }
      if (!gbm::create_device) {
        BOOST_LOG(error) << "[pipewire] GBM is unavailable for verified render-node capability discovery"sv;
        return -1;
      }
      gbm::gbm_t gbm_device {gbm::create_device(render_device.el)};
      if (!gbm_device) {
        BOOST_LOG(error) << "[pipewire] Could not create a GBM device for verified render node: " << dmabuf_device_.render_node;
        return -1;
      }
      auto egl_display {egl::make_display(gbm_device.get())};
      if (!egl_display) {
        BOOST_LOG(error) << "[pipewire] Could not create an EGL display for verified render node: " << dmabuf_device_.render_node;
        return -1;
      }
      const char *vendor {eglQueryString(egl_display.get(), EGL_VENDOR)};
      display_is_nvidia = vendor && std::string_view {vendor}.contains("NVIDIA");
      if (eglQueryDmaBufFormatsEXT && eglQueryDmaBufModifiersEXT) {
        query_dmabuf_formats(egl_display.get());
      }
      BOOST_LOG(info) << "PIPEWIRE_DMABUF_DEVICE source=verified_render_node render_node=" << dmabuf_device_.render_node << " formats=" << n_dmabuf_infos;
      return 0;
    }

    /**
     * @brief Query DMA-BUF capabilities without crossing capture-session trust boundaries.
     *
     * @return Zero on success, or -1 when the selected endpoint is unavailable.
     */
    int get_dmabuf_modifiers() {
      n_dmabuf_infos = 0;
      for (auto &info : dmabuf_infos) {
        info.modifiers.clear();
      }
      if (dmabuf_device_.origin == pipewire_capture::dmabuf_device_origin_e::verified_render_node) {
        return get_render_node_dmabuf_modifiers();
      }
      if (wl_display.init() < 0) {
        return -1;
      }

      auto egl_display = egl::make_display(wl_display.get());
      if (!egl_display) {
        return -1;
      }

      // Detect if this is a pure NVIDIA system (not hybrid Intel+NVIDIA)
      // On hybrid systems, the wayland compositor typically runs on Intel,
      // so DMA-BUFs from portal will come from Intel and cannot be imported into CUDA.
      // Check if Intel GPU exists - if so, assume hybrid system and disable CUDA DMA-BUF.
      bool has_intel_gpu = std::ifstream("/sys/class/drm/card0/device/vendor").good() ||
                           std::ifstream("/sys/class/drm/card1/device/vendor").good();
      if (has_intel_gpu) {
        // Read vendor IDs to check for Intel (0x8086)
        auto check_intel = [](const std::string &path) {
          if (std::ifstream f(path); f.good()) {
            std::string vendor;
            f >> vendor;
            return vendor == "0x8086";
          }
          return false;
        };
        bool intel_present = check_intel("/sys/class/drm/card0/device/vendor") ||
                             check_intel("/sys/class/drm/card1/device/vendor");
        if (intel_present) {
          BOOST_LOG(info) << "[pipewire] Hybrid GPU system detected (Intel + discrete) - CUDA will use memory buffers"sv;
          display_is_nvidia = false;
        } else {
          // No Intel GPU found, check if NVIDIA is present
          const char *vendor = eglQueryString(egl_display.get(), EGL_VENDOR);
          if (vendor && std::string_view(vendor).contains("NVIDIA")) {
            BOOST_LOG(info) << "[pipewire] Pure NVIDIA system - DMA-BUF will be enabled for CUDA"sv;
            display_is_nvidia = true;
          }
        }
      }

      if (eglQueryDmaBufFormatsEXT && eglQueryDmaBufModifiersEXT) {
        query_dmabuf_formats(egl_display.get());
      }

      return 0;
    }

    platf::mem_type_e mem_type;
    wl::display_t wl_display;
    std::array<struct dmabuf_format_info_t, MAX_DMABUF_FORMATS> dmabuf_infos;
    int n_dmabuf_infos {0};
    bool display_is_nvidia = false;  // Track if display GPU is NVIDIA
    pipewire_capture::dmabuf_device_t dmabuf_device_;  ///< Trusted endpoint used for DMA-BUF capability discovery.
    std::chrono::nanoseconds delay;
    std::optional<std::uint64_t> last_pts {};
    std::optional<std::uint64_t> last_seq {};
    std::uint64_t sequence {};
    uint32_t framerate_numerator {0};  ///< Requested rational frame-rate numerator.
    uint32_t framerate_denominator {1};  ///< Requested rational frame-rate denominator.
    bool first_frame_timeout_logged_ {false};  ///< Whether starvation before the first real producer frame has been reported.

  protected:
    /**
     * @brief Bind DMA-BUF discovery to the exact render node returned by a verified stream.
     *
     * @param render_node Verified stream producer's selected render node.
     * @return True when the path is a canonical direct-discovery endpoint.
     */
    bool set_verified_dmabuf_render_node(const std::string_view render_node) {
      const auto device {pipewire_capture::verified_render_node_dmabuf_device(render_node)};
      if (!device) {
        return false;
      }
      dmabuf_device_ = *device;
      return true;
    }

    // Allow subclasses to access for pipewire requirements setup and stream dead checks
    pipewire_t pipewire;  ///< Pipewire.
    std::shared_ptr<shared_state_t> shared_state;  ///< Shared state.
  };
}  // namespace pipewire
