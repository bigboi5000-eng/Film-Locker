/**
 * Bring an existing watchlist in, at sign-up or any time after.
 *
 * Everybody arriving already keeps a list somewhere — a note on their
 * phone, a screenshot of someone's recommendations, a message thread.
 * Asking them to type forty titles into a search box one at a time is
 * asking them not to bother, and an empty locker is the thing most
 * likely to make somebody close the app and not come back.
 *
 * Two ways in, because those are the two shapes a list actually arrives
 * in. A screenshot already had a pipeline — the share sheet and the
 * camera button have used it for months. Pasted text had one too, at
 * POST /movies/ai-extract, which no screen in the app had ever called:
 * the endpoint was written and then orphaned.
 *
 * Both run in dryRun, so nothing is saved until the films are on screen
 * and ticked. A list from somewhere else is exactly where a wrong match
 * is likely — a line reading "Heat" could be four films — and quietly
 * writing forty of those into a new user's locker is a worse first
 * impression than the empty one it replaced.
 *
 * The results go to ShareFilmSheet, the same confirmation the share
 * flow uses, with exitAppOnReturn={false}: that sheet closes the APP
 * when it was opened from another app's share, which would be a
 * memorable way to end somebody's first minute.
 */
import React, { useCallback, useState } from 'react';
import { View, TouchableOpacity, ScrollView, ActivityIndicator, StyleSheet, Alert, Linking, KeyboardAvoidingView, Platform } from 'react-native';
import { Text, TextInput } from '@/components/AppText';
import { useRouter, useLocalSearchParams } from 'expo-router';
import { Ionicons } from '@expo/vector-icons';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import {
  useAiExtract,
  useExtractFromImage,
  ExtractFromImageBodyMimeType,
  type GeminiMovieMatch,
} from '@workspace/api-client-react';
import {
  pickImageFromLibrary,
  takeFilmPhoto,
  type PickResult,
} from '@/lib/pickFilmImage';
import { ShareFilmSheet } from '@/components/ShareFilmSheet';
import { IdentifyingOverlay } from '@/components/IdentifyingOverlay';
import { describeApiError } from '@/lib/apiErrors';
import { useThemedStyles } from '@/hooks/useThemedStyles';
import { useColors } from '@/hooks/useColors';
import type { Palette } from '@/constants/colors';

/** Keeps a runaway paste from becoming a runaway Gemini bill. */
const MAX_TEXT = 4000;

export default function ImportWatchlistScreen() {
  const styles = useThemedStyles(makeStyles);
  const colors = useColors();
  const insets = useSafeAreaInsets();
  const router = useRouter();
  /** "onboarding" when this is part of signing up, so Skip reads right. */
  const { from } = useLocalSearchParams<{ from?: string }>();
  const isOnboarding = from === 'onboarding';

  const { mutateAsync: aiExtract } = useAiExtract();
  const { mutateAsync: extractFromImage } = useExtractFromImage();

  const [text, setText] = useState('');
  const [busy, setBusy] = useState<'text' | 'image' | null>(null);
  const [matches, setMatches] = useState<GeminiMovieMatch[]>([]);
  const [listTitle, setListTitle] = useState<string | null>(null);
  const [sheetOpen, setSheetOpen] = useState(false);

  /** Skipped, or closed having added nothing: back the way we came. */
  const leave = useCallback(() => {
    if (isOnboarding) router.replace('/(tabs)');
    else router.back();
  }, [isOnboarding, router]);

  /**
   * Finished, having actually added something.
   *
   * Not the same as `leave`. Whichever door you came in by — sign-up,
   * Settings, the empty watchlist — the thing you want to look at after
   * importing twenty titles is the list they went into, so Done lands
   * there rather than back on the screen you left. Which is also why its
   * arrow points forward.
   *
   * dismissAll first so Settings is not left underneath: a back gesture
   * off the watchlist should leave the app, not reopen the screen the
   * import was started from.
   */
  const finish = useCallback(() => {
    if (router.canDismiss()) router.dismissAll();
    router.replace('/(tabs)/watchlist');
  }, [router]);

  const show = useCallback((found: GeminiMovieMatch[], title: string | null) => {
    if (found.length === 0) {
      Alert.alert(
        'No films found',
        'Nothing in there looked like a film title. Try one title per line, or a clearer screenshot.',
      );
      return;
    }
    setMatches(found);
    setListTitle(title);
    setSheetOpen(true);
  }, []);

  const runText = useCallback(async () => {
    const trimmed = text.trim();
    if (!trimmed || busy) return;
    setBusy('text');
    try {
      const data = await aiExtract({ data: { text: trimmed.slice(0, MAX_TEXT), dryRun: true } });
      show(data.matches ?? [], data.listTitle ?? null);
    } catch (err) {
      const d = describeApiError(err, { action: 'read that list' });
      Alert.alert(d.title, d.message);
    } finally {
      setBusy(null);
    }
  }, [text, busy, aiExtract, show]);

  const runImage = useCallback(
    async (result: PickResult) => {
      if (!result.ok) {
        // Same handling as the camera button on Home. 'cancelled' says
        // nothing: that is somebody changing their mind, not a fault.
        const isCamera = result.source === 'camera';
        if (result.reason === 'permission-denied') {
          Alert.alert(
            isCamera ? 'Camera access needed' : 'Photo access needed',
            isCamera
              ? 'Film Locker needs camera access to photograph a list.'
              : 'Film Locker needs photo access to read a screenshot.',
            [
              { text: 'Not now', style: 'cancel' },
              { text: 'Open Settings', onPress: () => { void Linking.openSettings(); } },
            ],
          );
        } else if (result.reason !== 'cancelled') {
          Alert.alert('Could not read that image', 'Please try again.');
        }
        return;
      }

      setBusy('image');
      try {
        const data = await extractFromImage({
          data: {
            imageBase64: result.image.base64,
            mimeType: result.image.mimeType as ExtractFromImageBodyMimeType,
            dryRun: true,
          },
        });
        show(data.matches ?? [], data.listTitle ?? null);
      } catch (err) {
        const d = describeApiError(err, { action: 'read that screenshot' });
        Alert.alert(d.title, d.message);
      } finally {
        setBusy(null);
      }
    },
    [extractFromImage, show],
  );

  const pickImage = useCallback(() => {
    Alert.alert('Read a list from an image', 'A screenshot of a list, or a photo of one.', [
      { text: 'Take a photo', onPress: () => { void takeFilmPhoto().then(runImage); } },
      { text: 'Choose a screenshot', onPress: () => { void pickImageFromLibrary().then(runImage); } },
      { text: 'Cancel', style: 'cancel' },
    ]);
  }, [runImage]);

  return (
    <View style={[styles.root, { paddingTop: insets.top }]}>
      <View style={styles.header}>
        <TouchableOpacity onPress={leave} style={styles.headerBtn} hitSlop={10} activeOpacity={0.7}>
          <Ionicons
            name={isOnboarding ? 'close' : 'chevron-back'}
            size={24}
            color={colors.text}
          />
        </TouchableOpacity>
        <Text style={styles.headerTitle}>Bring your list</Text>
        <TouchableOpacity onPress={leave} hitSlop={10} activeOpacity={0.7}>
          <Text style={styles.skip}>{isOnboarding ? 'Skip' : ''}</Text>
        </TouchableOpacity>
      </View>

      <KeyboardAvoidingView
        style={{ flex: 1 }}
        // "height" on Android, never undefined — undefined makes this do
        // nothing at all and the keyboard covers the box being typed into.
        behavior={Platform.OS === 'ios' ? 'padding' : 'height'}
      >
        <ScrollView
          contentContainerStyle={{ padding: 20, paddingBottom: insets.bottom + 32 }}
          keyboardShouldPersistTaps="handled"
        >
          <Text style={styles.lede}>
            Already keep a watchlist somewhere? Paste it in or send a screenshot, and
            the films will be found for you. Nothing is saved until you have seen them.
          </Text>

          <TouchableOpacity
            style={styles.bigBtn}
            onPress={pickImage}
            activeOpacity={0.85}
            disabled={busy !== null}
          >
            <Ionicons name="image-outline" size={20} color={colors.onColor} />
            <Text style={styles.bigBtnText}>Use a screenshot or photo</Text>
          </TouchableOpacity>

          <View style={styles.orRow}>
            <View style={styles.rule} />
            <Text style={styles.orText}>or paste a list</Text>
            <View style={styles.rule} />
          </View>

          <TextInput
            style={styles.input}
            value={text}
            onChangeText={setText}
            placeholder={'The Thing\nHeat\nPast Lives\nChernobyl'}
            placeholderTextColor={colors.textFaint}
            multiline
            textAlignVertical="top"
            maxLength={MAX_TEXT}
            editable={busy === null}
          />
          <Text style={styles.hint}>
            One title per line works best, but a paragraph is fine — the titles get
            picked out either way.
          </Text>

          <TouchableOpacity
            style={[styles.bigBtn, styles.secondary, !text.trim() && styles.disabled]}
            onPress={runText}
            activeOpacity={0.85}
            disabled={!text.trim() || busy !== null}
          >
            {busy === 'text' ? (
              <ActivityIndicator size="small" color={colors.primary} />
            ) : (
              <>
                <Ionicons name="sparkles" size={18} color={colors.primary} />
                <Text style={[styles.bigBtnText, styles.secondaryText]}>Find these films</Text>
              </>
            )}
          </TouchableOpacity>

          {/* Only at sign-up. Skip is the loudest thing on this screen for
              anybody whose list is not to hand, and without this line it
              reads as a one-time offer — so the cautious answer becomes
              "do it now, badly" or "never". Pointless on the way in from
              Settings, which is where it sends you.
              
              It names Settings alone on purpose. The shortcut on an empty
              watchlist is the other way here, but mentioning a condition
              at all made importing itself sound conditional, which it is
              not: it works with a thousand films already saved, and the
              sheet unticks the ones you have. */}
          {isOnboarding ? (
            <Text style={styles.later}>
              No list to hand? Skip this — you can import one at any time from
              Settings.
            </Text>
          ) : null}
        </ScrollView>
      </KeyboardAvoidingView>

      <IdentifyingOverlay
        visible={busy !== null}
        subtitle={
          busy === 'image' ? 'Gemini is reading your screenshot' : 'Gemini is reading your list'
        }
      />

      {/* exitAppOnReturn={false}: that sheet closes the APP when it was
          opened from another app's share, which is not how anybody's
          first minute should end. */}
      <ShareFilmSheet
        visible={sheetOpen}
        matches={matches}
        listTitle={listTitle}
        exitAppOnReturn={false}
        onClose={(addedCount) => {
          setSheetOpen(false);
          setMatches([]);
          setText('');
          // How the sheet was closed says what to do next. Nothing added
          // means the matches were wrong and they want another go, so
          // stay put. Something added means this is finished — leaving
          // somebody staring at an empty paste box having just imported
          // thirty titles reads as though it did not work, which is why
          // Done carries a forward arrow and lands in the app.
          //
          // "Add more" is the way to stay, and it is a separate callback
          // precisely because this one cannot serve both.
          if (addedCount > 0) finish();
        }}
        onAddMore={() => {
          setSheetOpen(false);
          setMatches([]);
          setText('');
        }}
      />
    </View>
  );
}

const makeStyles = (c: Palette) => StyleSheet.create({
  root: { flex: 1, backgroundColor: c.background },
  header: {
    flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between',
    paddingHorizontal: 16, paddingVertical: 12,
    borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: c.border,
  },
  headerBtn: { width: 40 },
  headerTitle: { fontSize: 17, fontFamily: 'Inter_600SemiBold', color: c.text },
  skip: { width: 40, textAlign: 'right', fontSize: 15, fontFamily: 'Inter_500Medium', color: c.primary },
  lede: {
    fontSize: 15, fontFamily: 'Inter_400Regular', color: c.textMuted,
    lineHeight: 21, marginBottom: 24,
  },
  bigBtn: {
    flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 10,
    backgroundColor: c.primary, borderRadius: 14, paddingVertical: 15,
  },
  bigBtnText: { fontSize: 15, fontFamily: 'Inter_600SemiBold', color: c.onColor },
  secondary: {
    backgroundColor: c.primarySoft,
    borderWidth: StyleSheet.hairlineWidth, borderColor: c.primaryMid,
  },
  secondaryText: { color: c.primary },
  disabled: { opacity: 0.5 },
  orRow: { flexDirection: 'row', alignItems: 'center', gap: 12, marginVertical: 24 },
  rule: { flex: 1, height: StyleSheet.hairlineWidth, backgroundColor: c.border },
  orText: { fontSize: 13, fontFamily: 'Inter_500Medium', color: c.textFaint },
  input: {
    minHeight: 150, borderRadius: 12, padding: 14,
    borderWidth: StyleSheet.hairlineWidth, borderColor: c.border,
    backgroundColor: c.surfaceSubtle,
    fontSize: 15, fontFamily: 'Inter_400Regular', color: c.text,
  },
  later: {
    fontSize: 13, fontFamily: 'Inter_400Regular', color: c.textFaint,
    textAlign: 'center', lineHeight: 19, marginTop: 24,
  },
  hint: {
    fontSize: 12, fontFamily: 'Inter_400Regular', color: c.textFaint,
    marginTop: 8, marginBottom: 20, lineHeight: 17,
  },
});
