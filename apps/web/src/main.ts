import { createApp } from 'vue';
import { createPinia } from 'pinia';
import { VueQueryPlugin } from '@tanstack/vue-query';
import App from './App.vue';
import { router } from './router';
import { queryClient, ApiError } from './lib/api';
import './style.css';

const app = createApp(App);
app.use(createPinia());
app.use(router);
app.use(VueQueryPlugin, { queryClient });

// Session expired while the app is open: send the user to the login page.
queryClient.getQueryCache().subscribe((e) => {
  if (e.type === 'updated' && e.query.state.error instanceof ApiError && e.query.state.error.status === 401) {
    if (router.currentRoute.value.path !== '/login') router.push('/login');
  }
});

app.mount('#app');
