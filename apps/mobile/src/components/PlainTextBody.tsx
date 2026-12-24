import React, { useMemo } from 'react'
import { Linking, Text, type StyleProp, type TextStyle } from 'react-native'
import { linkToOpen } from './emailDocument'
import { splitTextLinks } from './plainTextLinks'

interface PlainTextBodyProps {
  body: string
  style: StyleProp<TextStyle>
  linkColor: string
}

/** A message body that came without HTML, with its web addresses as links. */
export const PlainTextBody: React.FC<PlainTextBodyProps> = ({ body, style, linkColor }) => {
  const parts = useMemo(() => splitTextLinks(body), [body])

  const open = (href: string): void => {
    const url = linkToOpen(href)
    if (url) void Linking.openURL(url).catch(() => undefined)
  }

  return (
    <Text style={style}>
      {parts.map(({ text, href }, idx) =>
        href ? (
          <Text
            key={idx}
            accessibilityRole="link"
            onPress={() => open(href)}
            style={{ color: linkColor, textDecorationLine: 'underline' }}
          >
            {text}
          </Text>
        ) : (
          text
        )
      )}
    </Text>
  )
}
