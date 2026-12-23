import { useState } from 'react';
import { StyleSheet, Text } from 'react-native';
import { SafeAreaProvider, SafeAreaView } from 'react-native-safe-area-context';
import { WebView } from 'react-native-webview';

/** The page of the app. Put your stand here and in webview-lens.config.json ("remote"). */
const PAGE_URL = 'https://example.com';

export default function App() {
    const [message, setMessage] = useState('nothing yet');

    return (
        <SafeAreaProvider>
            <SafeAreaView style={styles.screen}>
                <Text style={styles.bar}>From the page: {message}</Text>
                <WebView
                    source={{ uri: PAGE_URL }}
                    // Lets webview-lens and chrome://inspect see the page, in development builds only.
                    webviewDebuggingEnabled={__DEV__}
                    onMessage={({ nativeEvent }) => setMessage(nativeEvent.data)}
                />
            </SafeAreaView>
        </SafeAreaProvider>
    );
}

const styles = StyleSheet.create({
    screen: { flex: 1, backgroundColor: '#1d2433' },
    bar: { padding: 16, fontSize: 16, color: '#fff' },
});
