function NavigationIcon({ path }) {
  return (
    <svg
      aria-hidden="true"
      className="size-icon-lg"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d={path} />
    </svg>
  )
}

export function BackIcon() {
  return <NavigationIcon path="M15.5 4 7.5 12l8 8" />
}

export function CloseIcon() {
  return <NavigationIcon path="M5 5l14 14M19 5 5 19" />
}

export function CollapseIcon() {
  return <NavigationIcon path="m5 9 7 7 7-7" />
}
