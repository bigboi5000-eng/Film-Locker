import React, { useCallback, useEffect, useState } from 'react';
import { View, TouchableOpacity, StyleSheet, ActivityIndicator, KeyboardAvoidingView, Platform, ScrollView, Linking } from 'react-native';
import { Text, TextInput } from '@/components/AppText';
import { useSignUp } from '@clerk/expo';
// useSSO comes from the experimental entry point deliberately. The rest of
// this screen uses Clerk's Core 3 ("future") API — signIn.password(),
// signIn.finalize(), signIn.mfa — and the non-experimental useSSO is built on
// the legacy resources instead. Clerk's own source says as much: "For Core 3
// custom flows, use the experimental useSSO() hook from
// '@clerk/expo/experimental'. It uses future auth resources and activates
// completed sessions automatically."
//
// The difference that matters is what happens for a Google account that has
// no Clerk user yet. Both versions transfer the sign-in attempt to a sign-up,
// but the experimental one re-reads the verification straight off the client
// after the OAuth callback and finalizes the resulting session itself,
// instead of relying on a legacy resource kept in step with a future-mode
// client.
import { useSSO } from '@clerk/expo/experimental';
import * as WebBrowser from 'expo-web-browser';
import { Link, useRouter } from 'expo-router';
import { Ionicons } from '@expo/vector-icons';
import { Image } from 'expo-image';
import { webInputReset } from '@/lib/webInputReset';
import { useToast } from '@/components/ToastProvider';
import { SHOW_APPLE_SIGN_IN } from '@/lib/appleSignIn';
import { getOAuthRedirectUrl } from '@/lib/oauthRedirect';
import { clerkErrorMessage, clerkUnshownMessage } from '@/lib/clerkErrors';
import { PRIVACY_URL, TERMS_URL } from '@/lib/legalLinks';
import { useThemedStyles } from '@/hooks/useThemedStyles';
import { useColors } from '@/hooks/useColors';
import type { Palette } from '@/constants/colors';

WebBrowser.maybeCompleteAuthSession();

function useWarmUpBrowser() {
  useEffect(() => {
    if (Platform.OS !== 'android') return;
    void WebBrowser.warmUpAsync();
    return () => { void WebBrowser.coolDownAsync(); };
  }, []);
}

export default function SignUpScreen() {
  const colors = useColors();
  const styles = useThemedStyles(makeStyles);
  useWarmUpBrowser();
  const router = useRouter();
  const { signUp, errors, fetchStatus } = useSignUp();
  const { startSSOFlow } = useSSO();
  const { showToast } = useToast();

  const unshownError = clerkUnshownMessage(errors);

  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [code, setCode] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [oauthLoading, setOauthLoading] = useState<'google' | 'apple' | null>(null);

  // Deliberately no `if (isSignedIn) return null` here. That guard existed to
  // avoid flashing the form while a redirect was in flight, but isSignedIn
  // does not reliably flip on sign-out — so after signing out it rendered an
  // empty screen instead of the form the user had just been sent to.
  // Rendering the form to someone whose session is already gone is correct;
  // rendering nothing never is.

  /**
   * A throw, as opposed to a returned `{ error }`. These are onPress
   * callbacks, so a rejection in one is unhandled and the screen does not
   * react at all to the button being pressed. Clerk returns most failures,
   * which the banner above now shows; a transport fault still throws.
   */
  const reportThrow = useCallback((err: unknown, what: string) => {
    console.error(`${what} threw:`, err);
    showToast({
      title: what,
      subtitle: clerkErrorMessage(err) ?? 'Please try again.',
      variant: 'error',
    });
  }, [showToast]);

  const handleSignUp = async () => {
    try {
      const { error } = await signUp.password({ emailAddress: email, password });
      if (error) return;
      await signUp.verifications.sendEmailCode();
    } catch (err) { reportThrow(err, 'Could not create your account'); }
  };

  const handleVerify = async () => {
    try {
      await signUp.verifications.verifyEmailCode({ code });
      if (signUp.status === 'complete') {
        await signUp.finalize({
          navigate: ({ session }) => {
            if (session?.currentTask) return;
            router.replace('/welcome');
          },
        });
      }
    } catch (err) { reportThrow(err, 'Could not verify that code'); }
  };

  const handleOAuth = useCallback(async (strategy: 'oauth_google' | 'oauth_apple') => {
    setOauthLoading(strategy === 'oauth_google' ? 'google' : 'apple');
    try {
      // An explicit path makes the redirect URI more specific — Android's
      // Custom Tabs sometimes report a false "dismiss" for a bare scheme
      // redirect even after the OAuth provider actually completed. The URL
      // itself lives in one place because it also has to be allowlisted in
      // the Clerk Dashboard; see lib/oauthRedirect.ts.
      // The experimental hook activates the session itself (it calls
      // finalize internally), so there is no setActive to call here — a
      // non-null createdSessionId means we are already signed in.
      const { createdSessionId } = await startSSOFlow({
        strategy,
        redirectUrl: getOAuthRedirectUrl(),
      });
      if (createdSessionId) {
        router.replace('/welcome');
      } else {
        showToast({
          title: 'Sign-in did not complete',
          subtitle: 'Please try again.',
          variant: 'error',
        });
      }
    } catch (err) {
      // Show Clerk's own reason rather than a generic retry prompt: the
      // failures that actually happen here are configuration problems
      // (an un-allowlisted redirect URL, a provider not enabled on this
      // instance), and "Please try again" is wrong advice for all of them.
      console.error('OAuth error:', err);
      showToast({
        title: 'Sign-in failed',
        subtitle: clerkErrorMessage(err) ?? 'Please try again.',
        variant: 'error',
      });
    } finally {
      setOauthLoading(null);
    }
  }, [startSSOFlow, router, showToast]);

  // Email verification step
  if (
    signUp.status === 'missing_requirements' &&
    signUp.unverifiedFields.includes('email_address') &&
    signUp.missingFields.length === 0
  ) {
    return (
      <KeyboardAvoidingView style={styles.root} behavior={Platform.OS === 'ios' ? 'padding' : undefined}>
        <View style={styles.inner}>
          <Image source={require('@/assets/images/HEADER TRANS.png')} style={styles.logoImage} contentFit="contain" />
          <Text style={styles.title}>Verify your email</Text>
          <Text style={styles.subtitle}>We sent a code to {email}</Text>

          <Text style={styles.label}>Verification code</Text>
          <TextInput
            style={styles.input}
            value={code}
            onChangeText={setCode}
            placeholder="6-digit code"
            placeholderTextColor={colors.textFaint}
            keyboardType="number-pad"
            autoFocus
          />
          {errors?.fields?.code && (
            <Text style={styles.error}>{errors.fields.code.message}</Text>
          )}

          {/* Whatever Clerk said that no field slot above is going to
              show — a wrong password lands under the password box, but an
              already-live session, a rate limit, a dead network or a field
              this screen has no slot for had nowhere to appear at all, so
              a failed sign-in looked like a button that did nothing. */}
          {unshownError ? (
            <View style={styles.errorBanner}>
              <Ionicons name="alert-circle-outline" size={16} color={colors.destructive} />
              <Text style={styles.errorBannerText}>{unshownError}</Text>
            </View>
          ) : null}

          <TouchableOpacity
            style={[styles.primaryBtn, (!code || fetchStatus === 'fetching') && styles.btnDisabled]}
            onPress={handleVerify}
            disabled={!code || fetchStatus === 'fetching'}
            activeOpacity={0.85}
          >
            {fetchStatus === 'fetching'
              ? <ActivityIndicator color={colors.onColor} />
              : <Text style={styles.primaryBtnText}>Verify & Continue</Text>}
          </TouchableOpacity>

          <TouchableOpacity onPress={() => signUp.verifications.sendEmailCode()} style={styles.linkRow}>
            <Text style={styles.linkText}>Resend code</Text>
          </TouchableOpacity>

          {/* Required for Clerk bot protection */}
          <View nativeID="clerk-captcha" />
        </View>
      </KeyboardAvoidingView>
    );
  }

  return (
    <KeyboardAvoidingView style={styles.root} behavior={Platform.OS === 'ios' ? 'padding' : undefined}>
      <ScrollView contentContainerStyle={styles.scroll} keyboardShouldPersistTaps="handled">
        <View style={styles.inner}>
          {/* Branding */}
          <Image source={require('@/assets/images/HEADER TRANS.png')} style={styles.logoImage} contentFit="contain" />
          <Text style={styles.title}>Create your account</Text>
          <Text style={styles.subtitle}>Start building your personal film collection</Text>

          {/* Email */}
          <Text style={styles.label}>Email</Text>
          <TextInput
            style={styles.input}
            value={email}
            onChangeText={setEmail}
            placeholder="you@example.com"
            placeholderTextColor={colors.textFaint}
            autoCapitalize="none"
            keyboardType="email-address"
            autoComplete="email"
            returnKeyType="next"
          />
          {errors?.fields?.emailAddress && (
            <Text style={styles.error}>{errors.fields.emailAddress.message}</Text>
          )}

          {/* Password */}
          <Text style={styles.label}>Password</Text>
          <View style={styles.passwordRow}>
            <TextInput
              style={[styles.input, styles.passwordInput]}
              value={password}
              onChangeText={setPassword}
              placeholder="At least 8 characters"
              placeholderTextColor={colors.textFaint}
              secureTextEntry={!showPassword}
              autoComplete="new-password"
              returnKeyType="done"
            />
            <TouchableOpacity style={styles.eyeBtn} onPress={() => setShowPassword((v) => !v)}>
              <Ionicons name={showPassword ? 'eye-off-outline' : 'eye-outline'} size={20} color={colors.textMuted} />
            </TouchableOpacity>
          </View>
          {errors?.fields?.password && (
            <Text style={styles.error}>{errors.fields.password.message}</Text>
          )}

          {/* Whatever Clerk said that no field slot above is going to
              show — a wrong password lands under the password box, but an
              already-live session, a rate limit, a dead network or a field
              this screen has no slot for had nowhere to appear at all, so
              a failed sign-in looked like a button that did nothing. */}
          {unshownError ? (
            <View style={styles.errorBanner}>
              <Ionicons name="alert-circle-outline" size={16} color={colors.destructive} />
              <Text style={styles.errorBannerText}>{unshownError}</Text>
            </View>
          ) : null}

          {/* Create account button */}
          <TouchableOpacity
            style={[styles.primaryBtn, (!email || !password || fetchStatus === 'fetching') && styles.btnDisabled]}
            onPress={handleSignUp}
            disabled={!email || !password || fetchStatus === 'fetching'}
            activeOpacity={0.85}
          >
            {fetchStatus === 'fetching'
              ? <ActivityIndicator color={colors.onColor} />
              : <Text style={styles.primaryBtnText}>Create Account</Text>}
          </TouchableOpacity>

          {/* Divider */}
          <View style={styles.divider}>
            <View style={styles.dividerLine} />
            <Text style={styles.dividerText}>or</Text>
            <View style={styles.dividerLine} />
          </View>

          {/* Google */}
          <TouchableOpacity
            style={[styles.oauthBtn, oauthLoading === 'google' && styles.btnDisabled]}
            onPress={() => handleOAuth('oauth_google')}
            disabled={oauthLoading !== null}
            activeOpacity={0.85}
          >
            {oauthLoading === 'google'
              ? <ActivityIndicator color={colors.textStrong} size="small" />
              : <>
                  <Ionicons name="logo-google" size={18} color={colors.textStrong} />
                  <Text style={styles.oauthBtnText}>Continue with Google</Text>
                </>}
          </TouchableOpacity>

          {/* Apple — iOS only */}
          {SHOW_APPLE_SIGN_IN && (
            <TouchableOpacity
              style={[styles.oauthBtn, styles.appleBtn, oauthLoading === 'apple' && styles.btnDisabled]}
              onPress={() => handleOAuth('oauth_apple')}
              disabled={oauthLoading !== null}
              activeOpacity={0.85}
            >
              {oauthLoading === 'apple'
                ? <ActivityIndicator color={colors.onColor} size="small" />
                : <>
                    <Ionicons name="logo-apple" size={18} color={colors.background} />
                    <Text style={[styles.oauthBtnText, styles.appleBtnText]}>Continue with Apple</Text>
                  </>}
            </TouchableOpacity>
          )}

          {/* Sign in link */}
          <View style={styles.footerRow}>
            <Text style={styles.mutedText}>Already have an account? </Text>
            <Link href="/(auth)/sign-in">
              <Text style={styles.linkText}>Sign in</Text>
            </Link>
          </View>

          {/* Legal */}
          <Text style={styles.legalText}>
            By creating an account you agree to our{' '}
            <Text style={styles.legalLink} onPress={() => Linking.openURL(TERMS_URL)}>
              Terms of Service
            </Text>{' '}
            and{' '}
            <Text style={styles.legalLink} onPress={() => Linking.openURL(PRIVACY_URL)}>
              Privacy Policy
            </Text>
            .
          </Text>

          {/* Required for Clerk bot protection */}
          <View nativeID="clerk-captcha" />
        </View>
      </ScrollView>
    </KeyboardAvoidingView>
  );
}

const makeStyles = (c: Palette) => StyleSheet.create({
  root: { flex: 1, backgroundColor: c.background },
  scroll: { flexGrow: 1, justifyContent: 'center' },
  inner: { paddingHorizontal: 24, paddingVertical: 48 },
  logoImage: { width: 200, height: 85, marginBottom: 24, alignSelf: 'flex-start' },
  title: { fontSize: 26, fontFamily: 'Inter_700Bold', color: c.text, marginBottom: 6 },
  subtitle: { fontSize: 14, fontFamily: 'Inter_400Regular', color: c.textMuted, marginBottom: 28 },
  label: { fontSize: 13, fontFamily: 'Inter_600SemiBold', color: c.textStrong, marginBottom: 6 },
  input: {
    backgroundColor: c.surfaceSubtle,
    borderWidth: 1,
    borderColor: c.border,
    borderRadius: 10,
    paddingHorizontal: 14,
    paddingVertical: 12,
    fontSize: 15,
    fontFamily: 'Inter_400Regular',
    color: c.text,
    marginBottom: 14,
    ...webInputReset,
  },
  passwordRow: { position: 'relative' },
  passwordInput: { paddingRight: 46 },
  eyeBtn: { position: 'absolute', right: 14, top: 12 },
  errorBanner: {
    flexDirection: 'row', alignItems: 'flex-start', gap: 8,
    backgroundColor: c.destructiveSoft, borderRadius: 10,
    paddingVertical: 10, paddingHorizontal: 12, marginBottom: 14,
  },
  errorBannerText: {
    flex: 1, fontSize: 13, fontFamily: 'Inter_400Regular',
    color: c.destructive, lineHeight: 18,
  },
  error: { fontSize: 12, fontFamily: 'Inter_400Regular', color: c.destructive, marginTop: -10, marginBottom: 10 },
  primaryBtn: {
    backgroundColor: c.primary,
    borderRadius: 10,
    paddingVertical: 14,
    alignItems: 'center',
    marginTop: 4,
    marginBottom: 20,
  },
  btnDisabled: { opacity: 0.5 },
  primaryBtnText: { fontSize: 15, fontFamily: 'Inter_600SemiBold', color: c.onColor },
  divider: { flexDirection: 'row', alignItems: 'center', gap: 12, marginBottom: 16 },
  dividerLine: { flex: 1, height: 1, backgroundColor: c.border },
  dividerText: { fontSize: 13, fontFamily: 'Inter_400Regular', color: c.textFaint },
  oauthBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 10,
    borderWidth: 1,
    borderColor: c.border,
    borderRadius: 10,
    paddingVertical: 13,
    marginBottom: 12,
    backgroundColor: c.background,
  },
  oauthBtnText: { fontSize: 15, fontFamily: 'Inter_500Medium', color: c.textStrong },
  appleBtn: { backgroundColor: c.text, borderColor: c.text },
  appleBtnText: { color: c.background },
  footerRow: { flexDirection: 'row', justifyContent: 'center', marginTop: 24 },
  linkText: { fontSize: 14, fontFamily: 'Inter_600SemiBold', color: c.primary },
  linkRow: { alignItems: 'center', paddingVertical: 8 },
  mutedText: { fontSize: 14, fontFamily: 'Inter_400Regular', color: c.textMuted },
  legalText: {
    fontSize: 12, fontFamily: 'Inter_400Regular', color: c.textFaint,
    textAlign: 'center', marginTop: 16, lineHeight: 18,
  },
  legalLink: { fontSize: 12, fontFamily: 'Inter_600SemiBold', color: c.primary },
});
