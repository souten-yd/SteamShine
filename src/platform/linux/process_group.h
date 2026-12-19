/**
 * @file src/platform/linux/process_group.h
 * @brief Bounded shutdown for process groups started by SteamShine.
 */
#pragma once

// standard includes
#include <algorithm>
#include <cerrno>
#include <chrono>
#include <csignal>
#include <thread>

// platform includes
#include <sys/types.h>
#include <sys/wait.h>

namespace platf::process_group {
  /**
   * @brief Check whether a process group still has a member.
   *
   * An exited leader that has not been reaped still counts as a member.
   *
   * @param group Process group identifier.
   * @return True when at least one member remains.
   */
  inline bool exists(const pid_t group) {
    return ::kill(-group, 0) == 0 || errno == EPERM;
  }

  /**
   * @brief Wait for every group member to exit while reaping this process's children.
   *
   * @param group Process group whose leader may be a child of this process.
   * @param leader_reaped Updated when the leader has been collected.
   * @param leader_only Return as soon as the leader has been collected.
   * @param timeout Maximum time to wait.
   * @return True when the requested processes exited before the deadline.
   */
  inline bool wait_until_gone(const pid_t group, bool &leader_reaped, const bool leader_only, const std::chrono::milliseconds timeout) {
    const auto deadline {std::chrono::steady_clock::now() + timeout};
    while (true) {
      // Without reaping, the exited leader keeps its group alive until the deadline.
      pid_t reaped {};
      while ((reaped = ::waitpid(-group, nullptr, WNOHANG)) > 0) {
        leader_reaped |= reaped == group;
      }
      if ((leader_only && leader_reaped) || !exists(group)) {
        return true;
      }
      if (std::chrono::steady_clock::now() >= deadline) {
        return false;
      }
      std::this_thread::sleep_for(std::chrono::milliseconds {20});
    }
  }

  /**
   * @brief Stop the group leader, then its remaining members, and force-stop stragglers.
   *
   * The leader is signalled first because a compositor aborts when its nested
   * X server disappears before it has started its own shutdown.
   *
   * @param group Process group established before exec.
   * @param timeout Maximum graceful-shutdown time for the whole group.
   * @param leader_grace Part of @p timeout reserved for the leader alone.
   * @return True when every member exited without being force-stopped.
   */
  inline bool stop(const pid_t group, const std::chrono::milliseconds timeout, const std::chrono::milliseconds leader_grace = std::chrono::seconds {2}) {
    if (group <= 1) {
      return true;
    }
    const auto started {std::chrono::steady_clock::now()};
    bool leader_reaped {false};
    ::kill(group, SIGTERM);
    (void) wait_until_gone(group, leader_reaped, true, std::min(timeout, leader_grace));
    if (!exists(group)) {
      return true;
    }
    ::kill(-group, SIGTERM);
    const auto elapsed {std::chrono::duration_cast<std::chrono::milliseconds>(std::chrono::steady_clock::now() - started)};
    if (wait_until_gone(group, leader_reaped, false, std::max(std::chrono::milliseconds {0}, timeout - elapsed))) {
      return true;
    }
    ::kill(-group, SIGKILL);
    (void) wait_until_gone(group, leader_reaped, false, std::chrono::seconds {1});
    return false;
  }
}  // namespace platf::process_group
