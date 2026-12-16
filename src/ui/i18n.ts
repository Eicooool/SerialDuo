import { createContext, useContext } from 'react';
import type { Preferences } from '../bridge';

export type Text = (zh: string, en: string) => string;
const chinese: Text = zh => zh;
const english: Text = (_, en) => en;

export function textFor(language?: Preferences['language']) {
  return language === 'en' ? english : chinese;
}

export const TextContext = createContext(chinese);
export function useText() {
  return useContext(TextContext);
}
