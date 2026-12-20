import React from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import Slider from '@react-native-community/slider';
import Svg, { Path } from 'react-native-svg';
import { useTranslation } from '../../shared/localization/useLanguage';
import {
  DEFAULT_REVERB_SETTINGS,
  REVERB_PARAMETERS,
  sameReverbSettings,
} from '../../utils/reverb';

function formatValue(key, value, translate) {
  if (key === 'decayTenths') {
    return translate('reverbSeconds', {
      whole: Math.floor(value / 10),
      fraction: value % 10,
    });
  }
  if (key === 'preDelayMs') return translate('reverbMilliseconds', { value });
  return `${value}%`;
}

export default function ReverbSettings({ control, expanded, onToggle, muted }) {
  const translate = useTranslation();
  const { display, change } = control;
  const atDefaults = sameReverbSettings(display, DEFAULT_REVERB_SETTINGS);
  return (
    <View style={styles.section}>
      <View style={styles.row}>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={translate('reverbSettings')}
          accessibilityHint={muted ? translate('reverbPreviewHint') : undefined}
          accessibilityState={{ expanded }}
          onPress={onToggle}
          style={({ pressed }) => [styles.toggle, pressed && styles.pressed]}
        >
          <Svg width={16} height={16} viewBox="0 0 16 16" accessible={false}>
            <Path
              d={expanded ? 'M3 10l5-5 5 5' : 'M3 6l5 5 5-5'}
              stroke="#cabaff"
              strokeWidth={2}
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </Svg>
          <Text style={styles.action}>
            {translate(expanded ? 'reverbParameters' : 'reverbSettings')}
          </Text>
        </Pressable>
        {expanded && (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={translate('resetReverbSettings')}
            accessibilityState={{ disabled: atDefaults }}
            disabled={atDefaults}
            onPress={() => change(DEFAULT_REVERB_SETTINGS)}
            style={({ pressed }) => [
              styles.reset,
              (atDefaults || pressed) && styles.pressed,
            ]}
          >
            <Text style={styles.action}>{translate('reset')}</Text>
          </Pressable>
        )}
      </View>
      {expanded &&
        REVERB_PARAMETERS.map(({ key, label, min, max }) => {
          const value = display[key];
          const text = formatValue(key, value, translate);
          const update = (next, commit) =>
            change((current) => ({ ...current, [key]: next }), commit);
          return (
            <View key={key}>
              <View style={styles.row} accessibilityElementsHidden>
                <Text style={styles.label}>{translate(label)}</Text>
                <Text style={styles.number}>{text}</Text>
              </View>
              <Slider
                style={styles.slider}
                accessibilityLabel={translate(label)}
                accessibilityHint={muted ? translate('reverbPreviewHint') : undefined}
                accessibilityValue={{ min, max, now: value, text }}
                minimumValue={min}
                maximumValue={max}
                step={1}
                value={value}
                tapToSeek
                onValueChange={(next) => update(next, false)}
                onSlidingComplete={(next) => update(next, true)}
                minimumTrackTintColor="#b9a4ff"
                maximumTrackTintColor="#555557"
              />
            </View>
          );
        })}
    </View>
  );
}

const styles = StyleSheet.create({
  section: {
    marginHorizontal: 8,
    borderTopWidth: StyleSheet.hairlineWidth,
    borderColor: '#555557',
  },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    flexWrap: 'wrap',
  },
  toggle: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    minHeight: 44,
    flexGrow: 1,
  },
  reset: { minHeight: 44, justifyContent: 'center', paddingLeft: 8 },
  pressed: { opacity: 0.5 },
  action: { color: '#cabaff', fontSize: 15, fontWeight: '600', flexShrink: 1 },
  label: { color: '#fff', fontSize: 15, fontWeight: '500' },
  number: { color: '#ddd', fontSize: 15, fontVariant: ['tabular-nums'] },
  slider: { height: 44 },
});
