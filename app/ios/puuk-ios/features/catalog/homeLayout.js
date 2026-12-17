// Leave room above the tabs for a shelf heading and the tops of its covers.
export function getWaveHeight(height, miniPlayerHeight, tabHeight) {
  const available = height - miniPlayerHeight - tabHeight;
  const shelfPreview = Math.min(140, Math.round(available * 0.24));
  return Math.max(0, Math.min(Math.round(height * 0.69), available - shelfPreview));
}
