// react-native-webview adds it to every page; a browser does not have it.
const bridge = window.ReactNativeWebView;
let sent = 0;

document.getElementById('origin').textContent = location.origin;
document.getElementById('bridge').textContent = bridge ? 'connected' : 'none, this is a browser';

document.getElementById('send').addEventListener('click', () => {
    sent += 1;
    bridge?.postMessage(`message ${sent}`);
    console.log(`Sent to the app: message ${sent}`);
});

console.log(`Page opened: ${location.origin}, bridge ${bridge ? 'connected' : 'missing'}`);
