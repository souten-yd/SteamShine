/**
 * @file tests/unit/platform/linux/test_process_group.cpp
 * @brief Test bounded shutdown of owned process groups.
 */
#ifdef __linux__
  #include "../../../tests_common.h"

  // standard includes
  #include <string>

  // platform includes
  #include <sys/prctl.h>
  #include <unistd.h>

  // local includes
  #include <src/platform/linux/process_group.h>

using namespace std::literals;

namespace {
  /**
   * @brief Adopt orphaned script members because a container init may never reap them.
   */
  class ProcessGroupTest: public ::testing::Test {
  protected:
    void SetUp() override {
      ASSERT_EQ(::prctl(PR_SET_CHILD_SUBREAPER, 1), 0);
    }

    void TearDown() override {
      ::prctl(PR_SET_CHILD_SUBREAPER, 0);
    }
  };

  /**
   * @brief Process group running one shell script with its output captured.
   */
  class script_group_t {
  public:
    /**
     * @brief Start the script in its own group and wait for its ready marker.
     *
     * @param script Shell program that prints `R` once its traps are installed.
     */
    explicit script_group_t(const char *script) {
      int pipe_fds[2];
      if (::pipe(pipe_fds) != 0) {
        return;
      }
      group = ::fork();
      if (group == 0) {
        ::setpgid(0, 0);
        ::dup2(pipe_fds[1], STDOUT_FILENO);
        ::close(pipe_fds[0]);
        ::close(pipe_fds[1]);
        ::execl("/bin/sh", "sh", "-c", script, nullptr);
        ::_exit(127);
      }
      ::setpgid(group, group);
      ::close(pipe_fds[1]);
      output = pipe_fds[0];
      char marker {};
      ready = ::read(output, &marker, 1) == 1 && marker == 'R';
    }

    ~script_group_t() {
      if (group > 0 && platf::process_group::exists(group)) {
        ::kill(-group, SIGKILL);
        ::waitpid(group, nullptr, 0);
      }
      ::close(output);
    }

    /**
     * @brief Read everything printed after the ready marker.
     *
     * @return Output collected until every group member closed the pipe.
     */
    std::string remaining_output() const {
      std::string result;
      char character {};
      while (::read(output, &character, 1) == 1) {
        result.push_back(character);
      }
      return result;
    }

    pid_t group {-1};  ///< Process group started for the script.
    int output {-1};  ///< Read end of the script output.
    bool ready {false};  ///< Whether the script installed its signal handlers.
  };
}  // namespace

TEST_F(ProcessGroupTest, ReturnsAsSoonAsAnUnreapedLeaderExits) {
  const script_group_t process {"trap 'exit 0' TERM; printf R; while :; do sleep 0.02; done"};
  ASSERT_TRUE(process.ready);
  const auto started {std::chrono::steady_clock::now()};
  EXPECT_TRUE(platf::process_group::stop(process.group, 10s));
  EXPECT_LT(std::chrono::steady_clock::now() - started, 3s);
  EXPECT_FALSE(platf::process_group::exists(process.group));
}

TEST_F(ProcessGroupTest, StopsTheLeaderBeforeItsChildren) {
  const script_group_t process {
    "(trap 'printf M; exit 0' TERM; printf R; while :; do sleep 0.02; done) & "
    "trap 'printf L; exit 0' TERM; while :; do sleep 0.02; done"
  };
  ASSERT_TRUE(process.ready);
  std::this_thread::sleep_for(100ms);
  EXPECT_TRUE(platf::process_group::stop(process.group, 10s));
  EXPECT_EQ(process.remaining_output(), "LM");
}

TEST_F(ProcessGroupTest, ForceStopsMembersThatIgnoreTermination) {
  const script_group_t process {"trap '' TERM; printf R; while :; do sleep 0.02; done"};
  ASSERT_TRUE(process.ready);
  const auto started {std::chrono::steady_clock::now()};
  EXPECT_FALSE(platf::process_group::stop(process.group, 300ms, 100ms));
  EXPECT_GE(std::chrono::steady_clock::now() - started, 300ms);
  EXPECT_FALSE(platf::process_group::exists(process.group));
}

TEST_F(ProcessGroupTest, IgnoresInvalidGroups) {
  EXPECT_TRUE(platf::process_group::stop(-1, 1s));
  EXPECT_TRUE(platf::process_group::stop(0, 1s));
  EXPECT_TRUE(platf::process_group::stop(1, 1s));
}
#endif
