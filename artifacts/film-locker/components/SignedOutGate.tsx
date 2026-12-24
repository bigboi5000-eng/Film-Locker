import React from 'react';
import { View, TouchableOpacity, StyleSheet } from 'react-native';
import { Text } from '@/components/AppText';
import { useRouter } from 'expo-router';
import { Ionicons } from '@expo/vector-icons';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useThemedStyles } from '@/hooks/useThemedStyles';
import { useColors } from '@/hooks/useColors';
import type { Palette } from '@/constants/colors';

/**
 * What a tab shows when nobody is signed in.
 *
 * Browsing films needs no account, and App Store guideline 5.1.1(v) requires
 * that it does not have one — an app may not demand registration to reach
 * features that are not account based. But a watchlist, an inbox and a
 * profile are account based by definition: there is nothing to show someone
 * who has no account, so these tabs explain that and offer the way in.
 *
 * Deliberately not a redirect. Bouncing someone to a sign-in screen for
 * tapping a tab is the behaviour that got the app rejected; this leaves them
 * exactly where they are, free to go back to browsing.
 *
 * And it says so, with a third action that goes to the films. Two sign-up
 * buttons and nothing else reads as a wall even when the screen behind it
 * genuinely has nothing to show a guest -- which is how 5.1.1(v) came back
 * a third time. Somebody who landed here by tapping along the tab bar
 * should be told in the same breath that browsing needs no account, and be
 * given the one tap that proves it.
 */
export function SignedOutGate({
  icon,
  title,
  blurb,
}: {
  icon: keyof typeof Ionicons.glyphMap;
  title: string;
  blurb: string;
}) {
  const colors = useColors();
  const styles = useThemedStyles(makeStyles);
  const router = useRouter();
  const insets = useSafeAreaInsets();

  return (
    <View style={[styles.root, { paddingTop: insets.top }]}>
      <View style={styles.iconCircle}>
        <Ionicons name={icon} size={30} color={colors.primary} />
      </View>

      <Text style={styles.title}>{title}</Text>
      <Text style={styles.blurb}>{blurb}</Text>

      <TouchableOpacity
        style={styles.primaryBtn}
        onPress={() => router.push('/(auth)/sign-up')}
        activeOpacity={0.85}
      >
        <Text style={styles.primaryBtnText}>Create an account</Text>
      </TouchableOpacity>

      <TouchableOpacity
        style={styles.secondaryBtn}
        onPress={() => router.push('/(auth)/sign-in')}
        activeOpacity={0.7}
      >
        <Text style={styles.secondaryBtnText}>I already have one</Text>
      </TouchableOpacity>

      <View style={styles.rule} />

      <Text style={styles.freeNote}>
        Browsing, searching and reading about films needs no account.
      </Text>
      <TouchableOpacity
        style={styles.browseBtn}
        onPress={() => router.replace('/(tabs)')}
        activeOpacity={0.7}
      >
        <Ionicons name="film-outline" size={16} color={colors.text} />
        <Text style={styles.browseBtnText}>Browse films</Text>
      </TouchableOpacity>
    </View>
  );
}

const makeStyles = (c: Palette) => StyleSheet.create({
  root: {
    flex: 1, backgroundColor: c.background,
    alignItems: 'center', justifyContent: 'center',
    paddingHorizontal: 32,
  },
  iconCircle: {
    width: 64, height: 64, borderRadius: 32,
    backgroundColor: c.primarySoft,
    alignItems: 'center', justifyContent: 'center',
    marginBottom: 20,
  },
  title: {
    fontSize: 20, fontFamily: 'Inter_700Bold', color: c.text,
    textAlign: 'center', marginBottom: 8,
  },
  blurb: {
    fontSize: 14, fontFamily: 'Inter_400Regular', color: c.textMuted,
    textAlign: 'center', lineHeight: 20, marginBottom: 28,
  },
  primaryBtn: {
    backgroundColor: c.primary, borderRadius: 12,
    paddingVertical: 15, paddingHorizontal: 40,
    alignSelf: 'stretch', alignItems: 'center',
  },
  primaryBtnText: { fontSize: 16, fontFamily: 'Inter_600SemiBold', color: c.onColor },
  secondaryBtn: { paddingVertical: 16 },
  secondaryBtnText: { fontSize: 14, fontFamily: 'Inter_500Medium', color: c.primary },
  rule: {
    height: StyleSheet.hairlineWidth,
    backgroundColor: c.border,
    alignSelf: 'stretch',
    marginTop: 8,
    marginBottom: 20,
  },
  freeNote: {
    fontSize: 13, fontFamily: 'Inter_400Regular', color: c.textMuted,
    textAlign: 'center', marginBottom: 12,
  },
  browseBtn: {
    flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 8,
    borderWidth: StyleSheet.hairlineWidth, borderColor: c.border,
    borderRadius: 12, paddingVertical: 13, alignSelf: 'stretch',
  },
  browseBtnText: { fontSize: 15, fontFamily: 'Inter_600SemiBold', color: c.text },
});
