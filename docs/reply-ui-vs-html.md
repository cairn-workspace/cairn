# Reply components or an HTML page

Decide by where the result lives, not by how good it should look.

| The result is | Use | Because |
|---|---|---|
| Something to read, compare, adjust or choose in the conversation: a chart, a diagram, a calculator, icon directions side by side | Reply components, tags written bare in the reply (`UI_COMPONENTS` in `apps/nsh/src/lib/reply-ui/parse.ts`) | It appears while the reply is written, keeps its state when the reply ends, and wears the app's type, colours and controls |
| A file someone takes away: the final `.svg` or `.png` icon | The file, next to a component preview of the same SVG | The preview is for choosing, the file is for using |
| A picture that explains and that no component draws: an animated diagram, a day on a map, a simulation | A `widget` fence with an HTML fragment | It stands in the reply without a frame, in the app's type and colours (`apps/nsh/src/lib/widget.ts`), and may move and be used |
| A page of its own: a clickable prototype with several screens, a report, a game | An HTML page | It needs its own viewport, layout and scripts |
| A look the components cannot draw: glass that refracts what is behind it, blend modes, masks, noise textures, web fonts, 3D | An HTML page | Those need a browser engine |

`<svg>` in a reply draws shapes, paths, text, transforms, linear and radial gradients with `stop-opacity`, `opacity`, `clip-path`, `feDropShadow`, `feGaussianBlur` and the CSS `drop-shadow()` and `blur()`. An icon with a highlight, a soft glow and a shadow fits in that set, so an icon comparison is a component by default. `mask`, `mix-blend-mode`, `feTurbulence`, `pattern` and a filter on a whole group as one layer are outside it: a filter on a group applies to each shape in it.

Keep one design source: the component preview and the exported file use the same SVG.
