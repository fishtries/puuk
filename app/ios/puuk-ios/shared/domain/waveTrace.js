import { translateMessage } from '../localization/translations';

const actions = {
  start: 'waveActionStart',
  vibe_start: 'waveActionVibeStart',
  append: 'waveActionAppend',
  sync: 'waveActionSync',
  resume: 'waveActionResume',
  after_reserve: 'waveActionAfterReserve',
  local_start: 'waveActionLocalStart',
  local_continue: 'waveActionLocalContinue',
};

const sources = {
  wave: 'waveSourceWave',
  favorites: 'waveSourceFavorites',
  discoveries: 'waveSourceDiscoveries',
  artist: 'waveSourceArtist',
  other: 'waveSourceOther',
  vault: 'waveSourceVault',
  recent: 'waveSourceRecent',
  current: 'waveSourceCurrent',
  taste: 'waveSourceTaste',
  group: 'waveSourceGroup',
  random: 'waveSourceRandom',
  alternate: 'waveSourceAlternate',
  local_neighbors: 'waveSourceLocalNeighbors',
  local_start: 'waveSourceLocalStart',
  local_library: 'waveSourceLocalLibrary',
};

export function describeWaveTrace(
  trace,
  translate = (key, values) => translateMessage(key, 'ru', values),
) {
  if (!trace) return undefined;
  const anchor = trace.anchor_title || trace.anchor_id;
  const positions = [
    ['wavePositionMix', trace.mix_position],
    ['wavePositionServer', trace.server_position],
    ['wavePositionIos', trace.start_position],
  ].filter(([, position]) => Number.isInteger(position));
  return (
    [
      actions[trace.action] && translate(actions[trace.action]),
      sources[trace.source] && translate(sources[trace.source]),
      anchor && translate('waveAnchor', { title: anchor }),
      positions
        .map(([label, position]) => translate(label, { position }))
        .join(' → '),
    ]
      .filter(Boolean)
      .join('\n') || undefined
  );
}
