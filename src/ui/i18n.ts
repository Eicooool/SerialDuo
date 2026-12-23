import { createContext, useContext } from 'react';
import type { GlobalSettings } from '../bridge';

export type Language = GlobalSettings['language'];
export type Text = (zh: string, en: string) => string;

const chinese: Text = zh => zh;
const english: Text = (_, en) => en;

export function textFor(language?: Language): Text {
  return language === 'en' ? english : chinese;
}

export const TextContext = createContext<Text>(chinese);

export function useText(): Text {
  return useContext(TextContext);
}
