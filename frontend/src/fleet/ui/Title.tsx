// A session's or an agent's title on one line: whole when it fits, else its start and "…": a title is read from its start,
// so its last words are never shown after a cut. The whole title is the hover title, and what assistive tech reads (the
// text is all there; only the drawing is cut). Styles: ui.css (.ui-title). Ids, paths and branches, told apart by their end,
// are cut in the middle instead (ui/MidCut).

export function Title({ text }: { text: string }) {
  return (
    <span className="ui-title" title={text}>
      {text}
    </span>
  );
}
