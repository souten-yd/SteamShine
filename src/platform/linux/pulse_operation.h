/**
 * @file src/platform/linux/pulse_operation.h
 * @brief Bounded waiting for PulseAudio asynchronous operations.
 */
#pragma once

// standard includes
#include <atomic>
#include <chrono>

namespace platf::pa {
  /**
   * @brief Wait for a PulseAudio callback without outliving its server connection.
   *
   * PulseAudio never invokes the callback of an operation it refused to create,
   * and silently cancels pending callbacks when the context closes. Waiting on
   * the alarm alone would therefore block forever once the audio server exits.
   *
   * @param created Whether PulseAudio returned a valid operation object.
   * @param alarm Alarm rung by the operation callback.
   * @param context_closed Set when the PulseAudio context has failed or terminated.
   * @param poll_interval Interval between checks for a closed context.
   * @return True when the callback rang the alarm; false when it can never run.
   */
  template<class Alarm>
  bool wait_for_operation(const bool created, Alarm &alarm, const std::atomic<bool> &context_closed, const std::chrono::milliseconds poll_interval = std::chrono::milliseconds {50}) {
    if (!created) {
      return false;
    }
    while (!alarm.wait_for(poll_interval)) {
      if (context_closed.load(std::memory_order_acquire)) {
        // The callback may have completed just before the context closed.
        return alarm.wait_for(std::chrono::milliseconds {0});
      }
    }
    return true;
  }
}  // namespace platf::pa
