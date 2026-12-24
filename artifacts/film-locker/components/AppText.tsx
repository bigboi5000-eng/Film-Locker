/**
 * Text and TextInput with a ceiling on how far the system font setting
 * scales them.
 *
 * WHY THIS EXISTS
 *
 * React Native's Text honours the OS font size with no upper bound, and
 * iOS's accessibility sizes go to 3.57x. Every screen in this app was laid
 * out against fixed pixel heights -- there are over a hundred `height:`
 * values in the stylesheets and the tab bar is a hard 62 -- so at those
 * sizes the text grew and nothing holding it did. Rows clipped, labels
 * collided, and buttons were pushed off the bottom of screens that could
 * not scroll. A person who sets large text because they cannot read small
 * text could not use the app at all.
 *
 * Capping is a compromise, deliberately. It is NOT the same as laying the
 * app out so it survives any size, which is the right fix and a much
 * larger one. What it does is let the setting work over the range the
 * current layouts can take -- the whole non-accessibility range and a
 * little beyond -- rather than appearing to work and then breaking.
 *
 * So: import Text from here, not from 'react-native'. The cap is one
 * number in one place, which is the point; raise it as layouts are made
 * to flex.
 */
import { forwardRef } from 'react';
import {
  Text as RNText,
  TextInput as RNTextInput,
  type TextProps,
  type TextInputProps,
} from 'react-native';

/**
 * 1.5x.
 *
 * iOS's non-accessibility sizes top out at 1.353x (xxxLarge), so every
 * size a person reaches through Settings -> Display & Brightness -> Text
 * Size is honoured in full. Past that are the accessibility sizes
 * (1.786x and up, to 3.571x), which these layouts cannot hold; they are
 * served 1.5x. Android's "largest" font setting is 1.3x, inside the cap.
 */
export const MAX_FONT_SCALE = 1.5;

/**
 * 1.15x, for chrome measured in single pixels rather than lines of text:
 * tab-bar labels at fontSize 10, badge counts at 9. These sit in boxes
 * sized to the icon beside them, so they have almost no room to grow, and
 * a tab label that wraps costs more legibility than the extra size buys.
 */
export const MAX_FONT_SCALE_COMPACT = 1.15;

export function Text({ maxFontSizeMultiplier = MAX_FONT_SCALE, ...rest }: TextProps) {
  return <RNText maxFontSizeMultiplier={maxFontSizeMultiplier} {...rest} />;
}

export const TextInput = forwardRef<RNTextInput, TextInputProps>(
  ({ maxFontSizeMultiplier = MAX_FONT_SCALE, ...rest }, ref) => (
    <RNTextInput ref={ref} maxFontSizeMultiplier={maxFontSizeMultiplier} {...rest} />
  ),
);
TextInput.displayName = 'TextInput';

/**
 * The name is deliberately both a value and a type, so that call sites
 * keep working unchanged: `useRef<TextInput>(null)` is the standard way to
 * hold one of these for .focus(), and it was already written that way in
 * the search bar. Without this alias the import swap turns every such ref
 * into "refers to a value, but is being used as a type".
 */
export type TextInput = RNTextInput;
