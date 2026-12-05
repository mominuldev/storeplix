import type { CSSProperties } from 'react';

/** Icon assets exported from Figma into /public/themes/modern-commerce/icons (sizes = Figma root size). */
const ICONS = {
  'arrow-right': 20,
  'arrow-right-sm': 18,
  'arrow-up-right': 18,
  'arrows-clockwise': 22,
  bag: 20,
  'bag-inverse': 18,
  'caret-down': 14,
  'chat-circle-dots': 16,
  cash: 24,
  check: 16,
  'check-circle': 18,
  clock: 16,
  eyelet: 10,
  facebook: 20,
  heart: 20,
  info: 16,
  instagram: 20,
  lightning: 16,
  'lightning-sm': 14,
  list: 18,
  'list-lg': 22,
  lock: 18,
  menu: 20,
  minus: 16,
  package: 22,
  paperclip: 18,
  'paperclip-lg': 20,
  'paper-plane': 20,
  'paper-plane-right': 18,
  phone: 16,
  plus: 16,
  return: 24,
  ruler: 16,
  search: 20,
  'search-lg': 22,
  share: 18,
  sliders: 18,
  shield: 24,
  snowflake: 16,
  sparkle: 16,
  'sparkle-sm': 14,
  star: 14,
  'star-inverse': 14,
  'star-outline': 16,
  tag: 18,
  tiktok: 20,
  trash: 16,
  truck: 24,
  'truck-sm': 18,
  user: 20,
  wallet: 20,
  whatsapp: 18,
  x: 24,
  youtube: 20,
} as const;

export type IconName = keyof typeof ICONS;

interface IconProps {
  name: IconName;
  /** Rendered size in px. Defaults to the asset's Figma size. */
  size?: number;
  className?: string;
  /** Keep the asset's own colors instead of tinting with currentColor. */
  original?: boolean;
}

export function Icon({ name, size = ICONS[name], className = '', original = false }: IconProps) {
  const src = `/themes/modern-commerce/icons/${name}.svg`;
  if (original) {
    return <img src={src} alt="" aria-hidden width={size} height={size} className={`shrink-0 ${className}`} />;
  }
  const style: CSSProperties = { width: size, height: size, maskImage: `url(${src})`, WebkitMaskImage: `url(${src})` };
  return <span aria-hidden className={`icon-mask ${className}`} style={style} />;
}
