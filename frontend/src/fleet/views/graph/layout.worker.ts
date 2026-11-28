// The Graph's layout off the page's thread, so laying out a large fleet never freezes the page: "For large graphs, static
// layouts should be computed in a web worker to avoid freezing the user interface" (d3/d3@7b634fc
// docs/d3-force/simulation.md:35), as Grafana's node graph runs its d3-force layout (grafana/grafana@fb5a7e9
// public/app/plugins/panel/nodeGraph/layout.worker.js). layoutGraph computes here exactly what it would on the page; one worker
// serves the Graph's requests one at a time (GraphLayout), each reply the Layout.
import { layoutGraph, type Layout, type LayoutNode } from "./model";

export interface LayoutRequest {
  nodes: LayoutNode[];
  pane: { w: number; h: number };
  last: Layout | null;
  keep: boolean;
}

self.onmessage = ({ data: { nodes, pane, last, keep } }: MessageEvent<LayoutRequest>) => {
  self.postMessage(layoutGraph(nodes, pane, last, keep));
};
