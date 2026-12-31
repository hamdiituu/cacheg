import { lazy } from 'react';

export const largeJsonLength = 65_536;
export const loadLargeValueText = () => import('./LargeValueText.js');
export const LargeValueText = lazy(loadLargeValueText);
