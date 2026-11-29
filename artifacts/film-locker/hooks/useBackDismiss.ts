import { useCallback, useRef } from 'react';
import { BackHandler } from 'react-native';
import { useFocusEffect } from 'expo-router';

/**
 * Let the Android back gesture close what is open on a screen, rather than
 * closing the app.
 *
 * The tab navigator already does the right thing with TABS: its
 * backBehavior sends you back through the ones you have visited and
 * finally to Home, and from Home there is genuinely nothing left to go
 * back to, so the app exits. That part was never the problem.
 *
 * The problem is everything a screen shows that is NOT a route. A search
 * on Home replaces the browse rails with results, and the recommendation
 * bar replaces them with its own — both are component state, so as far as
 * the navigator is concerned nothing has happened. Back therefore did
 * what back does on the first tab with an empty history: it quit. From
 * the user's side the app closed itself for the crime of being asked to
 * leave a search.
 *
 * A Modal does not need this. Android's back button fires a Modal's
 * onRequestClose and the Modal swallows the press, so the film sheet, the
 * filter sheet and the share sheet already behave. Only the inline
 * layers need declaring here.
 *
 * Steps are tried in order and the first one that is showing gets closed,
 * so they read outermost-last: list the thing nearest the user first.
 * When none is showing, the press is handed to the navigator untouched.
 *
 *     useBackDismiss([
 *       { when: tools.aiOpen, dismiss: tools.toggleAi },
 *       { when: searchQuery.length > 0, dismiss: () => setSearchQuery('') },
 *     ]);
 *
 * Only while the screen is focused, via useFocusEffect — two tabs both
 * listening would race, and the one you cannot see would sometimes win.
 */
export interface BackStep {
  /** Whether this layer is on screen now. */
  when: boolean;
  /** Close it. */
  dismiss: () => void;
}

export function useBackDismiss(steps: BackStep[]): void {
  /**
   * The current steps, read by the listener rather than closed over.
   *
   * `steps` is a fresh array on every render and `when` changes with every
   * keystroke in a search box. Depending on it would tear down and
   * re-register the native listener on each character, which is both
   * wasteful and a window in which a back press reaches nobody. Written
   * during render on purpose: the listener only ever reads it from a
   * callback, long after the commit.
   */
  const latest = useRef(steps);
  latest.current = steps;

  useFocusEffect(
    useCallback(() => {
      const onBack = () => {
        const open = latest.current.find((s) => s.when);
        // Nothing of ours is open, so this press is not ours to take.
        // Returning false lets the navigator pop, or exit.
        if (!open) return false;
        open.dismiss();
        return true;
      };

      const sub = BackHandler.addEventListener('hardwareBackPress', onBack);
      return () => sub.remove();
    }, []),
  );
}
