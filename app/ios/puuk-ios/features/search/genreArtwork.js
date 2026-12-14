// Artwork exported from the approved puuk-search-genre-families-b14c Canvas reference.
const artwork = {
  'electronic': {
    playBackgroundColor: '#EBA3B2',
    portrait: require('../../assets/genre-mixes/electronic.png'),
    still: require('../../assets/genre-mixes/electronic-still.jpg'),
    loop: require('../../assets/genre-mixes/electronic-loop.gif'),
  },
  'hip-hop': {
    playBackgroundColor: '#E69B71',
    portrait: require('../../assets/genre-mixes/hip-hop.png'),
    still: require('../../assets/genre-mixes/hip-hop-still.jpg'),
    loop: require('../../assets/genre-mixes/hip-hop-loop.gif'),
  },
  'pop': {
    playBackgroundColor: '#C9B7EE',
    portrait: require('../../assets/genre-mixes/pop.png'),
    still: require('../../assets/genre-mixes/pop-still.jpg'),
    loop: require('../../assets/genre-mixes/pop-loop.gif'),
  },
  'latin': {
    playBackgroundColor: '#DBBF77',
    portrait: require('../../assets/genre-mixes/latin.png'),
    still: require('../../assets/genre-mixes/latin-still.jpg'),
    loop: require('../../assets/genre-mixes/latin-loop.gif'),
  },
  'ambient': {
    playBackgroundColor: '#84D5C9',
    portrait: require('../../assets/genre-mixes/ambient.png'),
    still: require('../../assets/genre-mixes/ambient-still.jpg'),
    loop: require('../../assets/genre-mixes/ambient-loop.gif'),
  },
  'rock': {
    playBackgroundColor: '#A8BBD3',
    portrait: require('../../assets/genre-mixes/rock.png'),
    still: require('../../assets/genre-mixes/rock-still.jpg'),
    loop: require('../../assets/genre-mixes/rock-loop.gif'),
  },
  'folk-country': {
    playBackgroundColor: '#B9C698',
    portrait: require('../../assets/genre-mixes/folk-country.png'),
    still: require('../../assets/genre-mixes/folk-country-still.jpg'),
    loop: require('../../assets/genre-mixes/folk-country-loop.gif'),
  },
  'funk-disco': {
    playBackgroundColor: '#89D3E5',
    portrait: require('../../assets/genre-mixes/funk-disco.png'),
    still: require('../../assets/genre-mixes/funk-disco-still.jpg'),
    loop: require('../../assets/genre-mixes/funk-disco-loop.gif'),
  },
  'rnb-soul': {
    playBackgroundColor: '#F3A18A',
    portrait: require('../../assets/genre-mixes/rnb-soul.png'),
    still: require('../../assets/genre-mixes/rnb-soul-still.jpg'),
    loop: require('../../assets/genre-mixes/rnb-soul-loop.gif'),
  },
  'jazz': {
    playBackgroundColor: '#E4BA93',
    portrait: require('../../assets/genre-mixes/jazz.png'),
    still: require('../../assets/genre-mixes/jazz-still.jpg'),
    loop: require('../../assets/genre-mixes/jazz-loop.gif'),
  },
  'reggae': {
    playBackgroundColor: '#D995C6',
    portrait: require('../../assets/genre-mixes/reggae.png'),
    still: require('../../assets/genre-mixes/reggae-still.jpg'),
    loop: require('../../assets/genre-mixes/reggae-loop.gif'),
  },
  'soundtracks': {
    playBackgroundColor: '#CBDC8E',
    portrait: require('../../assets/genre-mixes/soundtracks.png'),
    still: require('../../assets/genre-mixes/soundtracks-still.jpg'),
    loop: require('../../assets/genre-mixes/soundtracks-loop.gif'),
  },
};

// Additional families share existing artwork and animation slots, never IDs.
export const sharedPalettes = new Map([
  ['blues', 'jazz'],
  ['classical', 'soundtracks'],
  ['brass-military', 'funk-disco'],
  ['children', 'pop'],
]);

export function genrePalette(id) {
  return sharedPalettes.get(id) ?? id;
}

export function genreArtwork(item) {
  // These two styles have their own art direction in the reference.
  if (item?.kind === 'style') {
    if (item.id === 'dream-pop') return artwork.pop;
    if (item.id === 'indie-rock') return artwork['folk-country'];
    return artwork[genrePalette(item.parent_id)] ?? artwork.pop;
  }
  return artwork[genrePalette(item?.id)] ?? artwork.pop;
}
