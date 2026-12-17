const copyIcon =
  '<svg aria-hidden="true" viewBox="0 0 16 16"><path d="M0 6.75C0 5.78.78 5 1.75 5h1.5a.75.75 0 0 1 0 1.5h-1.5a.25.25 0 0 0-.25.25v7.5c0 .14.11.25.25.25h7.5a.25.25 0 0 0 .25-.25v-1.5a.75.75 0 0 1 1.5 0v1.5A1.75 1.75 0 0 1 9.25 16h-7.5A1.75 1.75 0 0 1 0 14.25v-7.5ZM5 1.75C5 .78 5.78 0 6.75 0h7.5C15.22 0 16 .78 16 1.75v7.5A1.75 1.75 0 0 1 14.25 11h-7.5A1.75 1.75 0 0 1 5 9.25v-7.5Zm1.75-.25a.25.25 0 0 0-.25.25v7.5c0 .14.11.25.25.25h7.5a.25.25 0 0 0 .25-.25v-7.5a.25.25 0 0 0-.25-.25h-7.5Z"></path></svg>'
const copiedIcon =
  '<svg aria-hidden="true" viewBox="0 0 16 16"><path d="M13.78 4.22a.75.75 0 0 1 0 1.06l-7.25 7.25a.75.75 0 0 1-1.06 0L2.22 9.28a.75.75 0 0 1 1.06-1.06L6 10.94l6.72-6.72a.75.75 0 0 1 1.06 0Z"></path></svg>'

function getCode(callout: HTMLElement) {
  return [...callout.querySelectorAll("pre code")]
    .map((code) => {
      const element = code as HTMLElement
      return element.dataset.clipboard ? JSON.parse(element.dataset.clipboard) : element.innerText
    })
    .join("\n")
    .replace(/\n\n/g, "\n")
}

function addCopyButton(callout: HTMLElement, title: HTMLElement) {
  if (title.querySelector(".callout-copy-button") || !callout.querySelector("pre code")) return

  callout.classList.add("has-callout-copy")
  const button = document.createElement("button")
  button.className = "callout-copy-button"
  button.type = "button"
  button.innerHTML = copyIcon
  button.setAttribute("aria-label", "Copy code")
  button.title = "Copy code"

  const onClick = async (event: MouseEvent) => {
    event.stopPropagation()
    event.preventDefault()
    try {
      await navigator.clipboard.writeText(getCode(callout))
      button.innerHTML = copiedIcon
      button.setAttribute("aria-label", "Copied")
      button.title = "Copied"
      window.setTimeout(() => {
        button.innerHTML = copyIcon
        button.setAttribute("aria-label", "Copy code")
        button.title = "Copy code"
      }, 2000)
    } catch (error) {
      console.error(error)
    }
  }
  button.addEventListener("click", onClick)
  window.addCleanup(() => button.removeEventListener("click", onClick))
  title.append(button)
}

function toggleCallout(this: HTMLElement) {
  const outerBlock = this.parentElement!
  outerBlock.classList.toggle("is-collapsed")
  const content = outerBlock.getElementsByClassName("callout-content")[0] as HTMLElement
  if (!content) return
  const collapsed = outerBlock.classList.contains("is-collapsed")
  content.style.gridTemplateRows = collapsed ? "0fr" : "1fr"
}

function setupCallout() {
  const callouts = document.getElementsByClassName("callout") as HTMLCollectionOf<HTMLElement>
  for (const div of callouts) {
    const title = div.getElementsByClassName("callout-title")[0] as HTMLElement
    if (!title) continue
    addCopyButton(div, title)

    if (!div.classList.contains("is-collapsible")) continue
    const content = div.getElementsByClassName("callout-content")[0] as HTMLElement
    if (!content) continue

    title.addEventListener("click", toggleCallout)
    window.addCleanup(() => title.removeEventListener("click", toggleCallout))

    const collapsed = div.classList.contains("is-collapsed")
    content.style.gridTemplateRows = collapsed ? "0fr" : "1fr"
  }
}

document.addEventListener("nav", setupCallout)
