import 'retend-web/jsx-runtime';
import { hydrate } from 'retend-server/client';

import './styles/main.css';
import { createRouter } from '@/router';

hydrate(createRouter, { rootId: 'root' });
