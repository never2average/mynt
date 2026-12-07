"use client"

import { useTheme } from "next-themes"
import { Toaster as Sonner, type ToasterProps } from "sonner"

/** shadcn's Sonner toaster, in the studio's colours: a toast confirms a change that isn't otherwise visible (Pajamas,
 * saving and feedback), says it in 14px, and its one action is a labelled button ("View"). */
const Toaster = ({ ...props }: ToasterProps) => {
  const { theme = "system" } = useTheme()

  return (
    <Sonner
      theme={theme as ToasterProps["theme"]}
      className="toaster group"
      toastOptions={{ classNames: { toast: "text-sm", title: "text-sm", description: "text-xs", actionButton: "text-xs" } }}
      style={
        {
          "--normal-bg": "var(--popover)",
          "--normal-text": "var(--popover-foreground)",
          "--normal-border": "var(--border)",
        } as React.CSSProperties
      }
      {...props}
    />
  )
}

export { Toaster }
