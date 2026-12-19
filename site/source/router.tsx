import { defineRoutes, Router } from 'retend/router';
import { HomePage } from '@/pages/HomePage';

const routes = defineRoutes([
  {
    path: '/',
    component: HomePage,
    metadata: {
      title: '@adbl/cells — Reactive state for JavaScript',
      description:
        'Fine-grained reactive state for JavaScript with built-in async primitives. Dependencies track automatically, stale runs cancel via AbortSignal, and updates stay glitch-free.',
    },
  },
]);

export function createRouter() {
  return new Router({ routes });
}
