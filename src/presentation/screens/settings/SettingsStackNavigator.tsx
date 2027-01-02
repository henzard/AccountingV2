import React from 'react';
import { createNativeStackNavigator } from '@react-navigation/native-stack';
import { useAppTheme } from '../../theme/useAppTheme';
import type { SettingsStackParamList } from '../../navigation/types';
import { SettingsScreen } from './SettingsScreen';
import { NotificationPreferencesScreen } from './NotificationPreferencesScreen';
import { SyncHealthScreen } from './SyncHealthScreen';
import { CrashLogViewer } from './CrashLogViewer';
import { DeleteAccountScreen } from './DeleteAccountScreen';
import { McpAccessScreen } from './McpAccessScreen';

const Stack = createNativeStackNavigator<SettingsStackParamList>();

export function SettingsStackNavigator(): React.JSX.Element {
  const { colors } = useAppTheme();
  return (
    <Stack.Navigator
      screenOptions={{
        headerStyle: { backgroundColor: colors.surface },
        headerTintColor: colors.primary,
        headerTitleStyle: { fontFamily: 'PlusJakartaSans_700Bold' },
      }}
    >
      <Stack.Screen
        name="SettingsHome"
        component={SettingsScreen}
        options={{ title: 'Settings' }}
      />
      <Stack.Screen
        name="NotificationPreferences"
        component={NotificationPreferencesScreen}
        options={{ title: 'Notifications' }}
      />
      <Stack.Screen
        name="SyncHealth"
        component={SyncHealthScreen}
        options={{ title: 'Sync Health' }}
      />
      <Stack.Screen name="CrashLog" component={CrashLogViewer} options={{ title: 'Crash log' }} />
      <Stack.Screen name="McpAccess" component={McpAccessScreen} options={{ title: 'AI access' }} />
      <Stack.Screen
        name="DeleteAccount"
        component={DeleteAccountScreen}
        options={{ title: 'Delete account' }}
      />
    </Stack.Navigator>
  );
}
