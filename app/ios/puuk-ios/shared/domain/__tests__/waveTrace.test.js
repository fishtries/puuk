import { describeWaveTrace } from '../waveTrace';
import { translateMessage } from '../../localization/translations';

test.each([
  'wave',
  'favorites',
  'discoveries',
  'artist',
  'other',
  'vault',
  'recent',
])(
  'explains the %s session using the actual reference title in either language',
  (source) => {
    const trace = {
      source,
      anchor_id: 'internal-id',
      anchor_title: 'Days',
      action: 'vibe_start',
      server_position: 2,
    };
    for (const language of ['ru', 'en']) {
      const description = describeWaveTrace(trace, (key, values) =>
        translateMessage(key, language, values),
      );
      expect(description).toContain('Days');
      expect(description).not.toMatch(/internal-id|waveSource|waveAction/);
      expect(description.split('\n')).toHaveLength(4);
    }
  },
);
