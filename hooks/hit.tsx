import type { ClientModule } from 'claude-code'

// One run of text in a clickable region.
export type Part = { text: string; color?: string; dim?: boolean; strike?: boolean; bold?: boolean; small?: boolean; keep?: boolean }
// `left` reads from the start, `right` sits at the far end; a click anywhere posts `id`.
// `hover` recolors the text while the pointer is over it; absent, the text stays as drawn.
// `pad` is drawn inside the region, so the padding is clickable too (a row header's whole highlight).
export type HitProps = { id: string; left: Part[]; right?: Part[]; hover?: string; pad?: { x: string; y: string } }

// A click target drawn as plain text: hovering recolors the text, never a background, and a click
// anywhere in the region (not only on the words) posts the action to the hooks module.
const Hit: ClientModule<HitProps, { isHover: boolean }> = (props, surface) => {
  const { Box, Text } = surface.elements
  if (surface.state === undefined) {
    surface.onPointer(event => {
      if (event.type === 'enter') surface.setState({ isHover: true })
      else if (event.type === 'leave') surface.setState({ isHover: false })
      else if (event.type === 'down' && (event.button ?? 'left') === 'left') surface.post({ press: props.id })
    })
    surface.setState({ isHover: false })
  }
  const isHover = surface.state?.isHover === true
  const draw = (part: Part, i: number) => (
    <Text
      key={`p${i}`}
      color={isHover && props.hover && !part.keep ? props.hover : part.color}
      dimColor={!isHover && part.dim === true}
      strikethrough={part.strike === true}
      bold={part.bold === true}
      size={part.small ? 'footnote' : undefined}
    >
      {part.text}
    </Text>
  )
  return (
    <Box
      flexDirection="row"
      alignItems="center"
      {...(props.pad ? { paddingX: props.pad.x as 'md', paddingY: props.pad.y as 'sm' } : {})}
    >
      <Box flexDirection="row" flexShrink={1}>
        {props.left.map(draw)}
      </Box>
      <Box flexGrow={1} />
      {props.right?.map(draw)}
    </Box>
  )
}

export default Hit
