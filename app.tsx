import { definePluginApp } from '@get-bb/plugin-sdk/app';
import { ChainsSection } from './app/chains.tsx';

export default definePluginApp((app) => {
  app.slots.settingsSection({ id: 'chains', component: ChainsSection });
});
