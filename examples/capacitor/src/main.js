import { Capacitor } from '@capacitor/core';
import { Dialog } from '@capacitor/dialog';

const show = (id, text) => {
    document.getElementById(id).textContent = text;
};

show('source', import.meta.env.DEV ? 'your computer (Vite)' : 'the files inside the app');
show('origin', location.origin);
show('platform', Capacitor.getPlatform());

document.getElementById('native').addEventListener('click', async () => {
    await Dialog.alert({ title: 'Native dialog', message: 'The Capacitor bridge works.' });
    console.log('The native dialog was closed');
});

console.log(`Page opened: ${Capacitor.getPlatform()}, ${location.origin}`);
