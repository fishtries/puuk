import electronic from '../../ios/puuk-ios/assets/curated/electronic.jpg';
import ambient from '../../ios/puuk-ios/assets/curated/ambient.jpg';
import rap from '../../ios/puuk-ios/assets/curated/hip-hop.jpg';
import pop from '../../ios/puuk-ios/assets/curated/pop.jpg';
import rock from '../../ios/puuk-ios/assets/curated/rock.jpg';

export const genres = [
  ['Электроника', electronic, [0, 3, 4, 6, 8]],
  ['Хип-хоп', rap, [5, 0, 8]],
  ['Поп', pop, [2, 7, 1]],
  ['Эмбиент', ambient, [7, 3, 1, 4]],
  ['Рок', rock, [6, 2, 5]],
];
export const tracks = [
  ['Красный свет', 'Вектор'],
  ['Wild Horses', 'June Coast'],
  ['Без слов', 'Мира'],
  ['Deep Water', 'Northern Lights'],
  ['Alloy', 'NULA'],
  ['По шоссе', 'Тёплый фронт'],
  ['Metamorphosis', 'INTRA'],
  ['Точка схода', 'Мира, Вектор'],
  ['Concrete Dreams', 'Aster Lane'],
].map(([title, artist], id) => ({ id, title, artist }));
export const all = tracks.map((t) => t.id);
export const lists = [
  ['Ночной город', [5, 0, 2, 8, 3]],
  ['В фокусе', [3, 4, 7, 1]],
  ['В дороге', [1, 6, 5, 2, 0, 8]],
];
export const lines = [
  'Красный свет на стекле',
  'Тихо гаснут этажи',
  'Мы на скорости скользим',
  'Мимо спящих витрин',
  'Пока город молчит',
  'Пока небо горит',
  'Ещё один поворот',
  'И нас утро найдёт',
];
