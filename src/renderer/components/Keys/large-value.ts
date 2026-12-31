import { lazy } from 'react';

export const loadLargeValueText = () => import('./LargeValueText.js');
export const LargeValueText = lazy(loadLargeValueText);
