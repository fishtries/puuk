import React from 'react';
import TestRenderer, { act } from 'react-test-renderer';
import { ActionSheetIOS } from 'react-native';
import MixStyleMenu from '../MixStyleMenu';

jest.mock('expo-modules-core', () => ({ requireOptionalNativeModule: () => null }));
jest.mock('../../../shared/localization/useLanguage', () => ({
  useTranslation: () => key => key,
}));

test('older iOS clients ignore cancellation and a sheet response from a previous catalog', () => {
  const sheet = jest.spyOn(ActionSheetIOS, 'showActionSheetWithOptions').mockImplementation(() => {});
  const onSelect = jest.fn();
  const option = { id: 'trap', label: 'Trap' };
  const menu = options => (
    <MixStyleMenu options={options} onSelect={onSelect} subtitle="hip-hop mix" />
  );
  let tree;
  try {
    act(() => { tree = TestRenderer.create(menu([option])); });
    const open = () => tree.root.findByProps({ testID: 'your-mix-style-menu' }).props.onPress();
    act(open);
    const [config, cancel] = sheet.mock.lastCall;
    expect(config.options).toEqual(['✓ genreMixAllStyles', 'Trap', 'cancel']);
    act(() => cancel(config.cancelButtonIndex));
    act(open);
    const stale = sheet.mock.lastCall[1];
    act(() => tree.update(menu([{ id: 'rap', label: 'Cloud Rap' }])));
    act(() => stale(1));
    expect(onSelect).not.toHaveBeenCalled();
    act(open);
    act(() => sheet.mock.lastCall[1](1));
    expect(onSelect).toHaveBeenCalledWith('rap');
    act(open);
    act(() => tree.unmount());
    act(() => sheet.mock.lastCall[1](1));
    expect(onSelect).toHaveBeenCalledTimes(1);
  } finally {
    sheet.mockRestore();
  }
});
