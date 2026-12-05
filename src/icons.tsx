// Icons sourced from the internet:
// - Cloudflare (WARP): Simple Icons, CC0 — https://simpleicons.org/icons/cloudflare
// - Tor Browser rings: Font Awesome Brands, CC BY 4.0 — https://fontawesome.com/icons/tor-browser
// - Proxy / route, None / circle-minus, Reset / rotate-ccw, Settings: Lucide, ISC — https://lucide.dev

import type { JSX } from "solid-js"

function StrokeIcon(props: { children: JSX.Element }) {
  return (
    <svg
      width="15"
      height="15"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      stroke-width="1.8"
      stroke-linecap="round"
      stroke-linejoin="round"
      aria-hidden="true"
    >
      {props.children}
    </svg>
  )
}

function FillIcon(props: { viewBox: string; size?: number; children: JSX.Element }) {
  return (
    <svg
      width={props.size ?? 15}
      height={props.size ?? 15}
      viewBox={props.viewBox}
      fill="currentColor"
      aria-hidden="true"
    >
      {props.children}
    </svg>
  )
}

export function WarpIcon() {
  return (
    <FillIcon viewBox="0 0 24 24">
      <path d="M16.5088 16.8447c.1475-.5068.0908-.9707-.1553-1.3154-.2246-.3164-.6045-.499-1.0615-.5205l-8.6592-.1123a.1559.1559 0 0 1-.1333-.0713c-.0283-.042-.0351-.0986-.021-.1553.0278-.084.1123-.1484.2036-.1562l8.7359-.1123c1.0351-.0489 2.1601-.8868 2.5537-1.9136l.499-1.3013c.0215-.0561.0293-.1128.0147-.168-.5625-2.5463-2.835-4.4453-5.5499-4.4453-2.5039 0-4.6284 1.6177-5.3876 3.8614-.4927-.3658-1.1187-.5625-1.794-.499-1.2026.119-2.1665 1.083-2.2861 2.2856-.0283.31-.0069.6128.0635.894C1.5683 13.171 0 14.7754 0 16.752c0 .1748.0142.3515.0352.5273.0141.083.0844.1475.1689.1475h15.9814c.0909 0 .1758-.0645.2032-.1553l.12-.4268zm2.7568-5.5634c-.0771 0-.1611 0-.2383.0112-.0566 0-.1054.0415-.127.0976l-.3378 1.1744c-.1475.5068-.0918.9707.1543 1.3164.2256.3164.6055.498 1.0625.5195l1.8437.1133c.0557 0 .1055.0263.1329.0703.0283.043.0351.1074.0214.1562-.0283.084-.1132.1485-.204.1553l-1.921.1123c-1.041.0488-2.1582.8867-2.5527 1.914l-.1406.3585c-.0283.0713.0215.1416.0986.1416h6.5977c.0771 0 .1474-.0489.169-.126.1122-.4082.1757-.837.1757-1.2803 0-2.6025-2.125-4.727-4.7344-4.727" />
    </FillIcon>
  )
}

export function TorIcon() {
  return (
    <FillIcon viewBox="0 0 640 640">
      <path d="M320.5 529.4v-31c98.3-.3 177.9-80 177.9-178.4s-79.6-178.1-177.9-178.4v-31c115.5.2 208.9 93.9 208.9 209.4S436 529.2 320.5 529.4m0-108.6c55.4-.3 100.3-45.3 100.3-100.8S376 219.5 320.5 219.2v-31c72.6.3 131.4 59.2 131.4 131.8s-58.8 131.6-131.4 131.8zm0-155.1c29.7.3 53.8 24.5 53.8 54.3s-24 54-53.8 54.3zM64 320c0 141.4 114.6 256 256 256s256-114.6 256-256S461.4 64 320 64S64 178.6 64 320" />
    </FillIcon>
  )
}

export function ProxyIcon() {
  return (
    <StrokeIcon>
      <path d="M9 5h8.5a1 1 0 0 1 0 7h-11a1 1 0 0 0 0 7H15" />
      <circle cx="18" cy="19" r="3" />
      <circle cx="6" cy="5" r="3" />
    </StrokeIcon>
  )
}

export function NoneIcon() {
  return (
    <StrokeIcon>
      <circle cx="12" cy="12" r="10" />
      <path d="M8 12h8" />
    </StrokeIcon>
  )
}

export function ResetIcon() {
  return (
    <StrokeIcon>
      <path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8" />
      <path d="M3 3v5h5" />
    </StrokeIcon>
  )
}

export function PowerIcon() {
  return (
    <StrokeIcon>
      <path d="M12 2v10" />
      <path d="M18.4 6.6a9 9 0 1 1-12.77.04" />
    </StrokeIcon>
  )
}

export function GearIcon() {
  return (
    <StrokeIcon>
      <path d="M9.671 4.136a2.34 2.34 0 0 1 4.659 0 2.34 2.34 0 0 0 3.319 1.915 2.34 2.34 0 0 1 2.33 4.033 2.34 2.34 0 0 0 0 3.831 2.34 2.34 0 0 1-2.33 4.033 2.34 2.34 0 0 0-3.319 1.915 2.34 2.34 0 0 1-4.659 0 2.34 2.34 0 0 0-3.32-1.915 2.34 2.34 0 0 1-2.33-4.033 2.34 2.34 0 0 0 0-3.831A2.34 2.34 0 0 1 6.35 6.051a2.34 2.34 0 0 0 3.319-1.915" />
      <circle cx="12" cy="12" r="3" />
    </StrokeIcon>
  )
}
