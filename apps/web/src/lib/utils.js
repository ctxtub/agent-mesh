import { clsx } from 'clsx'
import { extendTailwindMerge } from 'tailwind-merge'

const merge = extendTailwindMerge({
  extend: {
    theme: { shadow: ['card', 'control', 'lift', 'pane', 'sheet'] },
    classGroups: {
      'font-size': [{ text: ['2xs', 'ui-caption', 'ui', 'ui-body', 'ui-title', 'ui-heading', 'ui-stat'] }],
    },
  },
})

export function cn(...inputs) {
  return merge(clsx(inputs))
}
