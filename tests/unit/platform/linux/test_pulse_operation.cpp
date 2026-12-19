/**
 * @file tests/unit/platform/linux/test_pulse_operation.cpp
 * @brief Tests for bounded PulseAudio operation waits.
 */

#ifdef __linux__

  // standard includes
  #include <atomic>
  #include <chrono>
  #include <future>
  #include <thread>

  // lib includes
  #include <gtest/gtest.h>

  // local includes
  #include "src/platform/linux/pulse_operation.h"
  #include "src/thread_safe.h"

namespace {
  using namespace std::literals;

  TEST(PulseOperationTest, RefusedOperationDoesNotWait) {
    auto alarm {safe::make_alarm<int>()};
    const std::atomic<bool> closed {false};
    EXPECT_FALSE(platf::pa::wait_for_operation(false, *alarm, closed, 1ms));
  }

  TEST(PulseOperationTest, CompletedOperationReturnsItsStatus) {
    auto alarm {safe::make_alarm<int>()};
    const std::atomic<bool> closed {false};
    alarm->ring(7);
    ASSERT_TRUE(platf::pa::wait_for_operation(true, *alarm, closed, 1ms));
    EXPECT_EQ(*alarm->status(), 7);
  }

  TEST(PulseOperationTest, WaitsForSlowCallbackWhileContextIsOpen) {
    auto alarm {safe::make_alarm<int>()};
    const std::atomic<bool> closed {false};
    std::jthread callback {[&alarm]() {
      std::this_thread::sleep_for(20ms);
      alarm->ring(0);
    }};
    EXPECT_TRUE(platf::pa::wait_for_operation(true, *alarm, closed, 1ms));
  }

  TEST(PulseOperationTest, CallbackBeforeContextClosureStillSucceeds) {
    auto alarm {safe::make_alarm<int>()};
    const std::atomic<bool> closed {true};
    alarm->ring(0);
    EXPECT_TRUE(platf::pa::wait_for_operation(true, *alarm, closed, 1ms));
  }

  TEST(PulseOperationTest, ContextClosureReleasesPendingWait) {
    auto alarm {safe::make_alarm<int>()};
    std::atomic<bool> closed {false};
    auto waiter {std::async(std::launch::async, [&]() {
      return platf::pa::wait_for_operation(true, *alarm, closed, 1ms);
    })};
    EXPECT_EQ(waiter.wait_for(20ms), std::future_status::timeout);
    closed.store(true);
    const auto released {waiter.wait_for(2s)};
    if (released != std::future_status::ready) {
      alarm->ring(-1);  // Let the async destructor finish after a regression.
    }
    ASSERT_EQ(released, std::future_status::ready);
    EXPECT_FALSE(waiter.get());
  }
}  // namespace

#endif
