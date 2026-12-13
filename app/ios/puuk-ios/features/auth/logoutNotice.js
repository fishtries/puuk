import { Alert } from 'react-native';
import { t } from '../../shared/storage/settings';

export async function reportLogout(operation) {
  try {
    const result = await operation;
    if (result === 'pending' || result === 'unconfirmed') {
      Alert.alert(t('logOut'), t(result === 'pending' ? 'logoutPending' : 'logoutUnconfirmed'));
    }
  } catch {
    Alert.alert(t('logOut'), t('logoutStorageFailed'));
  }
}
