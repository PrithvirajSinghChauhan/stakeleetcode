/**
 * Challenge Progress Monitor
 * 
 * This service regularly checks challenge progress and updates smart contracts
 * Runs in the browser for each active challenge
 */

import React from 'react';
import { ChallengeData, getUserChallenges, updateChallengeStatus } from './stellar';
import { trackUserProgress, verifyChallengeCompletion } from './leetcode-api';
import type { UserProgressSnapshot } from './leetcode-api';

export interface ProgressUpdate {
  challengeId: string;
  currentProgress: number;
  targetProgress: number;
  progressPercentage: number;
  lastChecked: string;
  isCompleted: boolean;
  isExpired: boolean;
  progressSnapshots: UserProgressSnapshot[];
  status: ChallengeData['status'];
}

class ChallengeProgressMonitor {
  private intervals: Map<string, ReturnType<typeof setInterval>> = new Map();
  private updateCallbacks: Map<string, (update: ProgressUpdate) => void> = new Map();
  private readonly CHECK_INTERVAL = 5 * 60 * 1000; // Check every 5 minutes

  /**
   * Start monitoring a specific challenge
   */
  startMonitoring(
    challenge: ChallengeData,
    onUpdate?: (update: ProgressUpdate) => void
  ) {
    if (onUpdate) {
      this.updateCallbacks.set(challenge.id, onUpdate);
    }

    // Don't monitor if already monitoring
    if (this.intervals.has(challenge.id)) {
      console.log(`Already monitoring challenge ${challenge.id}`);
      return;
    }

    console.log(`Starting progress monitoring for challenge ${challenge.id}`);

    // Check immediately
    this.checkProgress(challenge);

    // Then check periodically
    const interval = setInterval(() => {
      this.checkProgress(challenge);
    }, this.CHECK_INTERVAL);

    this.intervals.set(challenge.id, interval);
  }

  /**
   * Stop monitoring a specific challenge
   */
  stopMonitoring(challengeId: string) {
    const interval = this.intervals.get(challengeId);
    if (interval) {
      clearInterval(interval);
      this.intervals.delete(challengeId);
      this.updateCallbacks.delete(challengeId);
      console.log(`Stopped monitoring challenge ${challengeId}`);
    }
  }

  /**
   * Stop all monitoring
   */
  stopAll() {
    this.intervals.forEach((interval, challengeId) => {
      clearInterval(interval);
      console.log(`Stopped monitoring challenge ${challengeId}`);
    });
    this.intervals.clear();
    this.updateCallbacks.clear();
  }

  /**
   * Check progress for a challenge
   */
  private async checkProgress(challenge: ChallengeData) {
    try {
      console.log(`Checking progress for challenge ${challenge.id}...`);

      // Skip if already completed or failed
      if (challenge.status !== 'active') {
        this.stopMonitoring(challenge.id);
        return;
      }

      const now = new Date();
      const endDate = new Date(challenge.endDate);
      const isExpired = now > endDate;

      // Get current progress snapshots
      const progressSnapshots = await trackUserProgress(
        challenge.leetcodeUsername,
        new Date(challenge.startDate),
        isExpired ? endDate : now
      );

      let currentProgress = progressSnapshots.length > 0
        ? progressSnapshots[progressSnapshots.length - 1].questionsSolved
        : 0;

      let isCompleted = false;
      let status: ChallengeData['status'] = 'active';
      let snapshotsForStorage: UserProgressSnapshot[] = progressSnapshots;

      const lastCheckedAt = now.toISOString();

      // If challenge has expired, verify completion
      if (isExpired) {
        const verification = await verifyChallengeCompletion(
          challenge.leetcodeUsername,
          {
            goalType: challenge.goalType,
            targetCount: challenge.targetCount,
            startDate: challenge.startDate,
            endDate: challenge.endDate,
            dailyQuestions: challenge.dailyQuestions,
            weeklyQuestions: challenge.weeklyQuestions,
            weeks: challenge.weeks,
          }
        );

        isCompleted = verification.completed;
        status = verification.completed ? 'completed' : 'failed';
        currentProgress = verification.currentProgress;
        snapshotsForStorage = verification.progressSnapshots;

        updateChallengeStatus(challenge.id, status, currentProgress, {
          progressSnapshots: snapshotsForStorage,
          lastCheckedAt,
        });

        challenge.status = status;
        challenge.currentProgress = currentProgress;
        challenge.progressSnapshots = snapshotsForStorage;
        challenge.lastCheckedAt = lastCheckedAt;

        console.log(
          `Challenge ${challenge.id} ended: ${status} (${currentProgress}/${challenge.targetCount})`
        );
      } else {
        updateChallengeStatus(challenge.id, 'active', currentProgress, {
          progressSnapshots: snapshotsForStorage,
          lastCheckedAt,
        });

        challenge.currentProgress = currentProgress;
        challenge.progressSnapshots = snapshotsForStorage;
        challenge.lastCheckedAt = lastCheckedAt;
        challenge.status = 'active';
      }

      const progressPercentage = challenge.targetCount > 0
        ? Math.min((currentProgress / challenge.targetCount) * 100, 100)
        : 0;

      const update: ProgressUpdate = {
        challengeId: challenge.id,
        currentProgress,
        targetProgress: challenge.targetCount,
        progressPercentage,
        lastChecked: lastCheckedAt,
        isCompleted,
        isExpired,
        progressSnapshots: snapshotsForStorage,
        status,
      };

      // Call callback if registered
      const callback = this.updateCallbacks.get(challenge.id);
      if (callback) {
        callback(update);
      }

      // Stop monitoring once challenge is no longer active
      if (status !== 'active') {
        this.stopMonitoring(challenge.id);
      }

      console.log(`Progress update:`, update);
    } catch (error) {
      console.error(`Error checking progress for challenge ${challenge.id}:`, error);
    }
  }

  /**
   * Get monitoring status
   */
  getMonitoringStatus(challengeId: string): boolean {
    return this.intervals.has(challengeId);
  }

  /**
   * Get all monitored challenges
   */
  getMonitoredChallenges(): string[] {
    return Array.from(this.intervals.keys());
  }
}

// Export singleton instance
export const progressMonitor = new ChallengeProgressMonitor();

/**
 * Auto-start monitoring for all active challenges
 */
export function startMonitoringAllChallenges(
  publicKey: string,
  onUpdate?: (challengeId: string, update: ProgressUpdate) => void
) {
  const challenges = getUserChallenges(publicKey);
  const activeChallenges = challenges.filter(c => c.status === 'active');

  console.log(`Starting monitoring for ${activeChallenges.length} active challenges`);

  activeChallenges.forEach(challenge => {
    progressMonitor.startMonitoring(challenge, update => {
      if (onUpdate) {
        onUpdate(challenge.id, update);
      }
    });
  });
}

/**
 * React Hook for challenge progress monitoring
 */
export function useChallengeProgressMonitor(challenge: ChallengeData | null) {
  const [progressUpdate, setProgressUpdate] = React.useState<ProgressUpdate | null>(null);

  React.useEffect(() => {
    if (!challenge || challenge.status !== 'active') {
      return;
    }

    // Start monitoring with callback
    progressMonitor.startMonitoring(challenge, (update) => {
      setProgressUpdate(update);
    });

    // Cleanup
    return () => {
      progressMonitor.stopMonitoring(challenge.id);
    };
  }, [challenge?.id]);

  return progressUpdate;
}
