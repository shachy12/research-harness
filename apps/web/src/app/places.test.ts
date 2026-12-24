import { expect, it } from 'vitest'
import { placesOf } from './places'

it('changes only what the tab an address is for shows', () => {
  const places = placesOf('p', 'node=a&view=files&file=x.py&page=keys.md')
  expect(places.openNode).toBe('a')
  expect(places.graph).toBe('/projects/p?page=keys.md#graph')
  expect(places.node('b')).toBe('/projects/p?node=b&page=keys.md#graph')
  expect(places.node('b', 'src/a.py')).toBe('/projects/p?node=b&view=files&file=src%2Fa.py&page=keys.md#graph')
  expect(places.page('attacks/isd.md')).toBe('/projects/p?node=a&view=files&file=x.py&page=attacks%2Fisd.md#knowledge')
})
