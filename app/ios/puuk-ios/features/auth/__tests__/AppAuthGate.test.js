import React from 'react';
import TestRenderer, { act } from 'react-test-renderer';
import { ActivityIndicator, TouchableOpacity } from 'react-native';

import AppAuthGate from '../AppAuthGate';
import AccountScreen from '../AccountScreen';
import { t } from '../../../shared/storage/settings';

jest.mock('../AccountScreen', () => jest.fn(() => null));

describe('AppAuthGate', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  test('shows the loading indicator while auth is being checked', () => {
    let renderer;
    act(() => {
      renderer = TestRenderer.create(
        <AppAuthGate
          isChecking
          currentUser={null}
          onLoginSuccess={jest.fn()}
        />,
      );
    });

    expect(renderer.root.findByType(ActivityIndicator).props).toMatchObject({
      size: 'large',
      color: '#FA243C',
    });
    expect(AccountScreen).not.toHaveBeenCalled();
  });

  test('a failed storage check offers a local retry without discarding the saved session', () => {
    let renderer;
    const retry = jest.fn();
    const logout = jest.fn();
    act(() => {
      renderer = TestRenderer.create(
        <AppAuthGate restoreError={{ isStorage: true }} onRetryRestore={retry} onLogout={logout} />,
      );
    });
    expect(renderer.root.findByProps({ children: t('protectedStorageUnavailable') })).toBeTruthy();
    act(() => { renderer.root.findAllByType(TouchableOpacity)[0].props.onPress(); });
    expect(retry).toHaveBeenCalledTimes(1);
    expect(logout).not.toHaveBeenCalled();
    expect(AccountScreen).not.toHaveBeenCalled();
    act(() => renderer.unmount());
  });

  test('shows mandatory login for a signed-out user and forwards login success', () => {
    const onLoginSuccess = jest.fn();

    act(() => {
      TestRenderer.create(
        <AppAuthGate
          isChecking={false}
          currentUser={null}
          onLoginSuccess={onLoginSuccess}
        />,
      );
    });

    expect(AccountScreen.mock.calls[0][0]).toEqual(
      expect.objectContaining({
        currentUser: null,
        onLoginSuccess,
      }),
    );
  });
});
