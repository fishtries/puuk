import React, { forwardRef } from 'react';
import {
  Platform,
  StyleSheet,
  Text,
  TextInput,
  TouchableOpacity,
  View,
} from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { SymbolView } from 'expo-symbols';
import { useTranslation } from '../localization/useLanguage';

export const SEARCH_BAR_METRICS = {
  horizontalInset: 20,
  height: 44,
  borderRadius: 12,
  fontSize: 16,
  iconSize: 18,
  backgroundColor: '#1C1C1E',
  textColor: '#F6F6F6',
  placeholderColor: '#AEAEB2',
  clearIconColor: '#8E8E93',
};

const SearchBar = forwardRef(function SearchBar(
  {
    value = '',
    onChangeText,
    onClear,
    placeholder,
    accessibilityLabel,
    clearLabel,
    showCancel = false,
    onCancel,
    cancelLabel,
    accentColor = '#FFDAB9',
    style,
    fieldStyle,
    inputStyle,
    ...inputProps
  },
  ref,
) {
  const translate = useTranslation();
  const hasValue = Boolean(value);
  const handleClear = () => {
    if (onClear) {
      onClear();
    } else {
      onChangeText?.('');
    }
  };

  return (
    <View style={[styles.row, style]}>
      <View style={[styles.field, hasValue && styles.fieldWithClear, fieldStyle]}>
        <SymbolView
          name="magnifyingglass"
          size={SEARCH_BAR_METRICS.iconSize}
          weight="medium"
          tintColor={SEARCH_BAR_METRICS.placeholderColor}
          fallback={
            <Ionicons
              name="search"
              size={SEARCH_BAR_METRICS.iconSize}
              color={SEARCH_BAR_METRICS.placeholderColor}
            />
          }
        />
        <TextInput
          ref={ref}
          style={[styles.input, inputStyle]}
          value={value}
          onChangeText={onChangeText}
          placeholder={placeholder}
          placeholderTextColor={SEARCH_BAR_METRICS.placeholderColor}
          accessibilityLabel={accessibilityLabel ?? placeholder}
          clearButtonMode="never"
          returnKeyType="search"
          keyboardAppearance="dark"
          autoCorrect={false}
          autoCapitalize="none"
          {...inputProps}
        />
        {hasValue && (
          <TouchableOpacity
            onPress={handleClear}
            style={styles.clearButton}
            accessibilityRole="button"
            accessibilityLabel={clearLabel ?? translate('clearSearch')}
          >
            <SymbolView
              name="xmark.circle.fill"
              size={SEARCH_BAR_METRICS.iconSize}
              tintColor={SEARCH_BAR_METRICS.clearIconColor}
              fallback={
                <Ionicons
                  name="close-circle"
                  size={SEARCH_BAR_METRICS.iconSize}
                  color={SEARCH_BAR_METRICS.clearIconColor}
                />
              }
            />
          </TouchableOpacity>
        )}
      </View>
      {showCancel && onCancel && (
        <TouchableOpacity
          onPress={onCancel}
          style={styles.cancelButton}
          accessibilityRole="button"
          accessibilityLabel={cancelLabel ?? translate('cancel')}
        >
          <Text style={[styles.cancelText, { color: accentColor }]}>
            {cancelLabel ?? translate('cancel')}
          </Text>
        </TouchableOpacity>
      )}
    </View>
  );
});

export default SearchBar;

const styles = StyleSheet.create({
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    paddingHorizontal: SEARCH_BAR_METRICS.horizontalInset,
    paddingTop: 6,
    paddingBottom: 8,
  },
  field: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    minHeight: SEARCH_BAR_METRICS.height,
    backgroundColor: SEARCH_BAR_METRICS.backgroundColor,
    borderRadius: SEARCH_BAR_METRICS.borderRadius,
    borderCurve: 'continuous',
    paddingLeft: 12,
    paddingRight: 12,
  },
  fieldWithClear: {
    paddingRight: 0,
  },
  input: {
    flex: 1,
    minHeight: SEARCH_BAR_METRICS.height,
    fontSize: SEARCH_BAR_METRICS.fontSize,
    color: SEARCH_BAR_METRICS.textColor,
    paddingVertical: Platform.OS === 'android' ? 6 : 0,
  },
  clearButton: {
    width: SEARCH_BAR_METRICS.height,
    minHeight: SEARCH_BAR_METRICS.height,
    alignItems: 'center',
    justifyContent: 'center',
  },
  cancelButton: {
    minHeight: SEARCH_BAR_METRICS.height,
    justifyContent: 'center',
    paddingHorizontal: 4,
  },
  cancelText: {
    fontSize: SEARCH_BAR_METRICS.fontSize,
    fontWeight: '500',
  },
});
