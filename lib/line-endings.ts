// A textarea turns every line ending into "\n". Put the original ones back, so
// that saving does not change lines the user did not edit.
export function restoreLineEndings(original: string, edited: string) {
  const endings = original.match(/\r\n|\r|\n/g) ?? []
  if (!endings.some((ending) => ending !== "\n")) return edited

  const before = original.split(/\r\n|\r|\n/)
  const after = edited.split(/\r\n|\r|\n/)
  const shortest = Math.min(before.length, after.length)
  let start = 0
  while (start < shortest && before[start] === after[start]) start++
  let end = 0
  while (
    end < shortest - start &&
    before[before.length - 1 - end] === after[after.length - 1 - end]
  ) {
    end++
  }

  const count = (ending: string) => endings.filter((item) => item === ending).length
  const usual = ["\r\n", "\n", "\r"].sort((a, b) => count(b) - count(a))[0]
  const shift = before.length - after.length
  return after
    .map((line, index) => {
      if (index === after.length - 1) return line
      if (index < start || shift === 0) return line + (endings[index] ?? usual)
      // The ending before an unchanged line at the end of the file is also kept.
      if (index >= after.length - 1 - end) return line + (endings[index + shift] ?? usual)
      return line + usual
    })
    .join("")
}
