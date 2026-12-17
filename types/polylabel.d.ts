declare module "polylabel" {
  /** The point inside a polygon farthest from its edges, and that distance. */
  export default function polylabel(polygon: number[][][], precision?: number, debug?: boolean): number[] & { distance: number };
}
