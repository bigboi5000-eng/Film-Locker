/**
 * Somebody else's profile, pushed from wherever their name was tapped.
 *
 * The screen itself is UserProfileView, which the Profile tab renders
 * too — with your own id and no back arrow. Keeping one component means
 * one set of privacy rules, and the rules here are the fiddly ones:
 * watched films need a mutual follow, the watchlist needs only a one-way
 * one, and a block has to read as 404 rather than as a block.
 */
import React from 'react';
import { useLocalSearchParams, useRouter } from 'expo-router';
import { UserProfileView } from '@/components/UserProfileView';

export default function UserProfileScreen() {
  const { clerkId } = useLocalSearchParams<{ clerkId: string }>();
  const router = useRouter();
  return <UserProfileView clerkId={clerkId} onBack={() => router.back()} />;
}
