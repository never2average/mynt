"use client"

// Pickers, not ids: a searchable list to choose one thing from (a firm, a service), instead of pasting its id.
// shadcn's Command (cmdk), laid out in the drawer's body rather than in a popover, so the drawer's focus trap and
// scrolling hold it: a search field over a short list; arrows move, Enter chooses (and never submits the drawer, as
// Pajamas' forms ask of a search inside a list), and the chosen one is marked. PickerField binds it to a drawer's form.
import { Check } from "lucide-react"
import { Controller, useFormContext } from "react-hook-form"

import { FormField, type Option } from "@/components/form-drawer"
import { Command, CommandEmpty, CommandGroup, CommandInput, CommandItem, CommandList } from "@/components/ui/command"
import { cn } from "@/lib/utils"

export function SearchPicker({
  id,
  options,
  value,
  onChange,
  onBlur,
  searchLabel,
  empty = "No results found",
  loading,
  unavailable,
  invalid,
  describedBy,
  name,
}: {
  id?: string
  options: readonly Option[]
  value: string
  onChange: (v: string) => void
  onBlur?: () => void
  searchLabel: string
  empty?: string
  loading?: boolean
  unavailable?: string | null // why the list can't be shown ("Not available. …")
  invalid?: boolean
  describedBy?: string
  name?: string
}) {
  return (
    <Command
      className={cn("h-auto rounded-md border bg-transparent", invalid && "border-destructive")}
      // Search the label and the line under it, not the value (an id).
      filter={(v, search, keywords) => ((keywords ?? []).join(" ").toLowerCase().includes(search.toLowerCase()) ? 1 : 0)}
      onBlur={(e) => !e.currentTarget.contains(e.relatedTarget as Node | null) && onBlur?.()}
      data-picker={name}
    >
      <CommandInput id={id} placeholder="Search" aria-label={searchLabel} aria-invalid={invalid || undefined} aria-describedby={describedBy} onKeyDown={(e) => e.key === "Enter" && e.preventDefault()} />
      <CommandList className="max-h-56">
        {loading ? (
          <p className="py-6 text-center text-sm text-muted-foreground" data-picker-loading>
            Loading…
          </p>
        ) : unavailable ? (
          <p className="px-3 py-6 text-center text-sm text-muted-foreground" data-picker-unavailable>{`Not available. ${unavailable}`}</p>
        ) : (
          <>
            <CommandEmpty className="py-6 text-center text-sm text-muted-foreground">{empty}</CommandEmpty>
            <CommandGroup>
              {options.map((o) => (
                <CommandItem key={o.value} value={o.value} keywords={[o.label, o.description ?? ""]} disabled={o.disabled} onSelect={() => onChange(o.value)} aria-selected={value === o.value} data-picker-option={o.value} data-chosen={value === o.value ? "" : undefined}>
                  <Check className={cn("size-4", value === o.value ? "opacity-100" : "opacity-0")} aria-hidden />
                  <span className="flex min-w-0 flex-col">
                    <span className="truncate">{o.label}</span>
                    {o.description && <span className="truncate text-xs text-muted-foreground">{o.description}</span>}
                  </span>
                </CommandItem>
              ))}
            </CommandGroup>
          </>
        )}
      </CommandList>
    </Command>
  )
}

/** A drawer field that picks one of `options` by searching (its value is the option's value, e.g. an id). */
export function PickerField({ options, searchLabel, empty, loading, unavailable, ...base }: { name: string; label: string; optional?: boolean; description?: React.ReactNode; options: readonly Option[]; searchLabel?: string; empty?: string; loading?: boolean; unavailable?: string | null }) {
  const { control } = useFormContext()
  return (
    <FormField {...base}>
      {({ id, invalid, describedBy }) => (
        <Controller
          control={control}
          name={base.name}
          render={({ field }) => (
            <>
              <SearchPicker
                id={id}
                name={base.name}
                options={options}
                value={field.value ?? ""}
                onChange={(v) => field.onChange(v)}
                onBlur={field.onBlur}
                searchLabel={searchLabel ?? `Search ${base.label.toLowerCase()}`}
                empty={empty}
                loading={loading}
                unavailable={unavailable}
                invalid={invalid}
                describedBy={describedBy}
              />
              {field.value && (
                <p className="text-xs text-muted-foreground" data-picked>
                  {`Chosen: ${options.find((o) => o.value === field.value)?.label ?? field.value}`}
                </p>
              )}
            </>
          )}
        />
      )}
    </FormField>
  )
}
