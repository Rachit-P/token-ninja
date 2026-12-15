import { memo, ReactNode } from 'react';
import { Pressable, StyleSheet, Text, TextInput, View } from 'react-native';

import { Colors, useTheme, useThemedStyles } from '../theme';

export function Card({ title, children }: { title: string; children: ReactNode }) {
  const styles = useThemedStyles(makeStyles);
  return (
    <View style={styles.card}>
      <Text style={styles.cardTitle}>{title}</Text>
      {children}
    </View>
  );
}

function ChipsInner<T extends string>({
  options,
  selected,
  onSelect,
  testIDPrefix,
}: {
  options: { value: T; label: string }[];
  selected: T | undefined;
  onSelect: (value: T) => void;
  testIDPrefix: string;
}) {
  const styles = useThemedStyles(makeStyles);
  return (
    <View style={styles.chips}>
      {options.map((option) => {
        const active = option.value === selected;
        return (
          <Pressable
            key={option.value}
            testID={`${testIDPrefix}-${option.value}`}
            accessibilityRole="button"
            accessibilityState={{ selected: active }}
            onPress={() => onSelect(option.value)}
            style={[styles.chip, active && styles.chipActive]}
          >
            <Text style={[styles.chipText, active && styles.chipTextActive]}>{option.label}</Text>
          </Pressable>
        );
      })}
    </View>
  );
}

export function Button({
  label,
  onPress,
  testID,
  disabled,
  secondary,
}: {
  label: string;
  onPress: () => void;
  testID: string;
  disabled?: boolean;
  /** A quieter, outlined button for actions next to a main one. */
  secondary?: boolean;
}) {
  const styles = useThemedStyles(makeStyles);
  return (
    <Pressable
      testID={testID}
      accessibilityRole="button"
      accessibilityState={{ disabled }}
      disabled={disabled}
      onPress={onPress}
      style={[
        styles.button,
        secondary && styles.buttonSecondary,
        disabled && styles.buttonDisabled,
      ]}
    >
      <Text style={[styles.buttonText, secondary && styles.buttonTextSecondary]}>{label}</Text>
    </Pressable>
  );
}

export function AmountInput({
  value,
  onChangeText,
  placeholder,
  testID,
}: {
  value: string;
  onChangeText: (text: string) => void;
  placeholder: string;
  testID: string;
}) {
  const styles = useThemedStyles(makeStyles);
  const { colors, scheme } = useTheme();
  return (
    <TextInput
      testID={testID}
      style={styles.input}
      placeholderTextColor={colors.placeholder}
      keyboardAppearance={scheme}
      value={value}
      onChangeText={onChangeText}
      placeholder={placeholder}
      keyboardType="decimal-pad"
      inputMode="decimal"
      autoCorrect={false}
      maxLength={21}
    />
  );
}

export function Result({
  text,
  error,
  pending,
  testID,
}: {
  text?: string;
  error?: string;
  pending?: boolean;
  testID: string;
}) {
  const styles = useThemedStyles(makeStyles);
  if (error)
    return (
      <Text testID={testID} style={styles.error}>
        {error}
      </Text>
    );
  if (text)
    return (
      <Text testID={testID} style={[styles.result, pending && styles.stale]}>
        {text}
      </Text>
    );
  return null;
}

export const makeStyles = (c: Colors) =>
  StyleSheet.create({
    card: {
      backgroundColor: c.card,
      borderRadius: 16,
      padding: 16,
      gap: 12,
      shadowColor: '#000',
      shadowOpacity: c.shadowOpacity,
      shadowRadius: 8,
      shadowOffset: { width: 0, height: 2 },
    },
    cardTitle: { fontSize: 18, fontWeight: '600', color: c.text },
    text: { color: c.text },
    chips: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
    chip: {
      paddingHorizontal: 12,
      paddingVertical: 6,
      borderRadius: 999,
      borderWidth: 1,
      borderColor: c.border,
    },
    chipActive: { backgroundColor: c.accent, borderColor: c.accent },
    chipText: { color: c.text },
    chipTextActive: { color: c.onAccent },
    input: {
      borderWidth: 1,
      borderColor: c.border,
      borderRadius: 10,
      paddingHorizontal: 12,
      paddingVertical: 10,
      fontSize: 16,
      color: c.text,
    },
    button: {
      alignSelf: 'flex-start',
      paddingHorizontal: 16,
      paddingVertical: 10,
      borderRadius: 999,
      backgroundColor: c.accent,
    },
    buttonSecondary: {
      backgroundColor: 'transparent',
      borderWidth: 1,
      borderColor: c.border,
      paddingVertical: 6,
      paddingHorizontal: 12,
    },
    buttonDisabled: { opacity: 0.4 },
    buttonText: { color: c.onAccent, fontWeight: '600' },
    buttonTextSecondary: { color: c.text, fontWeight: '500' },
    mutedText: { color: c.mutedText },
    success: { color: c.success },
    result: { fontSize: 16, fontWeight: '500', color: c.text },
    // A result for older inputs, shown dimmed while the new quote loads.
    stale: { opacity: 0.4 },
    error: { color: c.error },
  });

/** Re-renders only when its options or selection change, not on every keystroke. */
export const Chips = memo(ChipsInner) as typeof ChipsInner;
