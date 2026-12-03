import { UserMessageAttachments } from "@/components/assistant-ui/attachment";
import { MarkdownText } from "@/components/assistant-ui/markdown-text";
import { Reasoning, ReasoningGroup } from "@/components/assistant-ui/reasoning";
import {
  AppendToFileToolCard,
  BashToolCard,
  CheckAppToolCard,
  CommitToolCard,
  DevServerLogsToolCard,
  DeletePathToolCard,
  ListFilesToolCard,
  MakeDirectoryToolCard,
  MovePathToolCard,
  ReadFileToolCard,
  ReplaceInFileToolCard,
  SearchFilesToolCard,
  WriteFileToolCard,
} from "@/components/assistant-ui/tool-cards";
import { ToolFallback } from "@/components/assistant-ui/tool-fallback";
import {
  groupConsecutiveToolCalls,
  REASONING_GROUP,
  ToolCallGroup,
} from "@/components/assistant-ui/tool-group";
import { TooltipIconButton } from "@/components/assistant-ui/tooltip-icon-button";
import { SlashCommandPopover, useSlashMenu } from "@/components/assistant-ui/slash-command-menu";
import { Button } from "@/components/ui/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { visibleCommands, type SlashCommand } from "@/lib/slash-commands";
import { cn } from "@/lib/utils";
import {
  ActionBarMorePrimitive,
  ActionBarPrimitive,
  AssistantIf,
  BranchPickerPrimitive,
  ComposerPrimitive,
  ErrorPrimitive,
  MessagePrimitive,
  ThreadPrimitive,
  type ToolCallMessagePartComponent,
} from "@assistant-ui/react";
import {
  ArrowDownIcon,
  ArrowUpIcon,
  CheckIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  CopyIcon,
  DownloadIcon,
  MoreHorizontalIcon,
  PencilIcon,
  SquareIcon,
} from "lucide-react";
import { createContext, useContext, useMemo, useRef, type FC, type PropsWithChildren, type ReactNode } from "react";

// How an answer's text is drawn: MarkdownText (no clickable links) unless the thread names its own.
const TextRenderer = createContext<FC>(MarkdownText);
// A chat's own cards for some of its tools' calls, by tool name (New app's draft_product card).
const ToolCards = createContext<Record<string, ToolCallMessagePartComponent>>({});

// `toolbar` sits in the composer, left of Send (Earn's wallet picker, like a model picker).
// `commands`: the chat's slash commands (lib/slash-commands.ts), those for `roles` only; typing "/"
// or the composer's "/" button lists them. `sendBlocked`: why the composer can't send yet (New app's
// products not picked): Send is disabled, Enter doesn't send, and the reason shows under the composer
// (and as the disabled Send's tooltip). `sendBlockedNote={false}`: the tooltip only, no line under it.
export const Thread: FC<{
  welcome?: ReactNode;
  /** Above the composer, in the thread's footer: the builder chat's live workflow run card. */
  aside?: ReactNode;
  disabledNote?: string;
  note?: ReactNode;
  placeholder?: string;
  Text?: FC;
  toolbar?: ReactNode;
  commands?: readonly SlashCommand[];
  roles?: readonly string[];
  sendBlocked?: string | null;
  sendBlockedNote?: boolean;
  toolCards?: Record<string, ToolCallMessagePartComponent>;
}> = ({
  welcome,
  aside,
  sendBlocked,
  sendBlockedNote = true,
  toolbar,
  commands,
  roles,
  disabledNote,
  note,
  placeholder,
  Text = MarkdownText,
  toolCards = NO_CARDS,
}) => {
  return (
    <TextRenderer.Provider value={Text}>
    <ToolCards.Provider value={toolCards}>
    <ThreadPrimitive.Root
      className="aui-root aui-thread-root @container flex h-full flex-col bg-background"
      style={{
        ["--thread-max-width" as string]: "44rem",
      }}
    >
      <ThreadPrimitive.Viewport className="aui-thread-viewport relative flex flex-1 flex-col overflow-x-hidden overflow-y-scroll px-4 pt-4">
        {welcome && (
          <AssistantIf condition={({ thread }) => thread.isEmpty}>
            {welcome}
          </AssistantIf>
        )}

        <ThreadPrimitive.Messages
          components={{
            UserMessage,
            EditComposer,
            AssistantMessage,
          }}
        />

        <ThreadPrimitive.ViewportFooter className={`aui-thread-viewport-footer sticky bottom-0 mx-auto group-data-[chat-align=left]/chat:ml-0 mt-auto flex w-full max-w-(--thread-max-width) flex-col gap-4 overflow-visible rounded-t-3xl bg-background pb-2 md:pb-3`}>
          <ThreadScrollToBottom />
          {aside}
          <Composer placeholder={placeholder} toolbar={toolbar} commands={commands} roles={roles} sendBlocked={sendBlocked} />
          {(disabledNote || (sendBlocked && sendBlockedNote)) && (
            <p className="aui-composer-disabled-note -mt-2 px-2 text-center group-data-[chat-align=left]/chat:text-left text-xs text-muted-foreground" data-send-blocked={sendBlocked && sendBlockedNote ? "" : undefined}>
              {(sendBlockedNote && sendBlocked) || disabledNote}
            </p>
          )}
          {note && <div className="aui-composer-note -mt-2 px-2 text-center group-data-[chat-align=left]/chat:text-left text-xs text-muted-foreground" data-composer-note>{note}</div>}
        </ThreadPrimitive.ViewportFooter>
      </ThreadPrimitive.Viewport>
    </ThreadPrimitive.Root>
    </ToolCards.Provider>
    </TextRenderer.Provider>
  );
};

const ThreadScrollToBottom: FC = () => {
  return (
    <ThreadPrimitive.ScrollToBottom asChild>
      <TooltipIconButton
        tooltip="Scroll to bottom"
        variant="outline"
        className="aui-thread-scroll-to-bottom absolute -top-12 z-10 self-center rounded-full p-4 disabled:invisible dark:bg-background dark:hover:bg-accent"
      >
        <ArrowDownIcon />
      </TooltipIconButton>
    </ThreadPrimitive.ScrollToBottom>
  );
};
const NO_COMMANDS: readonly SlashCommand[] = [];
const NO_CARDS: Record<string, ToolCallMessagePartComponent> = {};

const Composer: FC<{ placeholder?: string; toolbar?: ReactNode; commands?: readonly SlashCommand[]; roles?: readonly string[]; sendBlocked?: string | null }> = ({
  placeholder = "Tell the coding agent what to build or change...",
  toolbar,
  commands = NO_COMMANDS,
  roles,
  sendBlocked,
}) => {
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const shown = useMemo(() => visibleCommands(commands, roles), [commands, roles]);
  const menu = useSlashMenu(shown, inputRef);
  const commandsButton = shown.length ? (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button type="button" variant="ghost" size="sm" className="h-8 px-2.5 font-mono text-muted-foreground" aria-label="Commands" onClick={menu.openMenu} data-slash-button>
          /
        </Button>
      </TooltipTrigger>
      <TooltipContent side="bottom">Commands</TooltipContent>
    </Tooltip>
  ) : null;
  return (
    <ComposerPrimitive.Root className="aui-composer-root relative flex w-full flex-col has-[textarea:disabled]:opacity-60">
      <SlashCommandPopover menu={menu}>
        <ComposerPrimitive.AttachmentDropzone className="aui-composer-attachment-dropzone flex w-full flex-col rounded-2xl border border-input bg-background px-1 pt-2 transition-shadow outline-none has-[textarea:focus-visible]:border-ring has-[textarea:focus-visible]:ring-2 has-[textarea:focus-visible]:ring-ring/20 data-[dragging=true]:border-dashed data-[dragging=true]:border-ring data-[dragging=true]:bg-accent/50">
          <ComposerPrimitive.Input
            ref={inputRef}
            placeholder={placeholder}
            className="aui-composer-input mb-1 max-h-32 min-h-14 w-full resize-none bg-transparent px-4 pt-2 pb-3 text-sm outline-none placeholder:text-muted-foreground focus-visible:ring-0"
            rows={1}
            aria-label="Message input"
            onKeyDown={(e) => {
              menu.onKeyDown(e);
              // Blocked: Enter doesn't send (Shift+Enter still starts a new line).
              if (sendBlocked && e.key === "Enter" && !e.shiftKey) e.preventDefault();
            }}
          />
          <ComposerAction toolbar={toolbar} commandsButton={commandsButton} sendBlocked={sendBlocked} />
        </ComposerPrimitive.AttachmentDropzone>
      </SlashCommandPopover>
    </ComposerPrimitive.Root>
  );
};

const ComposerAction: FC<{ toolbar?: ReactNode; commandsButton?: ReactNode; sendBlocked?: string | null }> = ({ toolbar, commandsButton, sendBlocked }) => {
  return (
    <div className="aui-composer-action-wrapper relative mx-2 mb-2 flex items-center justify-between">
      {/* Mynt's coding agent takes text; attachments aren't sent. */}
      {toolbar || commandsButton ? (
        <div className="flex min-w-0 items-center gap-1" data-composer-toolbar>
          {commandsButton}
          {toolbar}
        </div>
      ) : (
        <span />
      )}

      <AssistantIf condition={({ thread }) => !thread.isRunning && Boolean(sendBlocked)}>
        {/* The reason as its tooltip; the wrapper carries it too, as some browsers show no tooltip on a disabled button. */}
        <span className="inline-flex" title={sendBlocked ?? undefined}>
          <Button type="button" variant="default" size="icon" className="aui-composer-send size-8 rounded-full" aria-label="Send message" title={sendBlocked ?? undefined} aria-description={sendBlocked ?? undefined} disabled data-send-blocked>
            <ArrowUpIcon className="aui-composer-send-icon size-4" />
          </Button>
        </span>
      </AssistantIf>

      <AssistantIf condition={({ thread }) => !thread.isRunning && !sendBlocked}>
        <ComposerPrimitive.Send asChild>
          <TooltipIconButton
            tooltip="Send message"
            side="bottom"
            type="submit"
            variant="default"
            size="icon"
            className="aui-composer-send size-8 rounded-full"
            aria-label="Send message"
          >
            <ArrowUpIcon className="aui-composer-send-icon size-4" />
          </TooltipIconButton>
        </ComposerPrimitive.Send>
      </AssistantIf>

      <AssistantIf condition={({ thread }) => thread.isRunning}>
        <ComposerPrimitive.Cancel asChild>
          <Button
            type="button"
            variant="default"
            size="icon"
            className="aui-composer-cancel size-8 rounded-full"
            aria-label="Stop generating"
          >
            <SquareIcon className="aui-composer-cancel-icon size-3 fill-current" />
          </Button>
        </ComposerPrimitive.Cancel>
      </AssistantIf>
    </div>
  );
};

const MessageError: FC = () => {
  return (
    <MessagePrimitive.Error>
      <ErrorPrimitive.Root className="aui-message-error-root mt-2 rounded-md border border-destructive bg-destructive/10 p-3 text-sm text-destructive dark:bg-destructive/5 dark:text-red-200">
        <ErrorPrimitive.Message className="aui-message-error-message line-clamp-2" />
      </ErrorPrimitive.Root>
    </MessagePrimitive.Error>
  );
};

// A run of reasoning parts is one collapsible Reasoning block above what follows; tool calls group as before.
const PartGroup: FC<PropsWithChildren<{ groupKey: string | undefined; indices: number[] }>> = ({ groupKey, indices, children }) =>
  groupKey === REASONING_GROUP ? (
    <ReasoningGroup startIndex={indices[0]} endIndex={indices[indices.length - 1]}>
      {children}
    </ReasoningGroup>
  ) : (
    <ToolCallGroup groupKey={groupKey} indices={indices}>
      {children}
    </ToolCallGroup>
  );

const AssistantMessage: FC = () => {
  const Text = useContext(TextRenderer);
  const cards = useContext(ToolCards);
  return (
    <MessagePrimitive.Root
      className="aui-assistant-message-root relative mx-auto group-data-[chat-align=left]/chat:ml-0 w-full max-w-(--thread-max-width) animate-in py-3 duration-150 fade-in slide-in-from-bottom-1"
      data-role="assistant"
    >
      <div className="aui-assistant-message-content px-2 text-sm leading-relaxed wrap-break-word text-foreground">
        <MessagePrimitive.Unstable_PartsGrouped
          groupingFunction={groupConsecutiveToolCalls}
          components={{
            Text,
            Reasoning,
            Group: PartGroup,
            tools: {
              by_name: {
                bashTool: BashToolCard,
                readFileTool: ReadFileToolCard,
                writeFileTool: WriteFileToolCard,
                listFilesTool: ListFilesToolCard,
                searchFilesTool: SearchFilesToolCard,
                replaceInFileTool: ReplaceInFileToolCard,
                appendToFileTool: AppendToFileToolCard,
                makeDirectoryTool: MakeDirectoryToolCard,
                movePathTool: MovePathToolCard,
                deletePathTool: DeletePathToolCard,
                commitTool: CommitToolCard,
                checkAppTool: CheckAppToolCard,
                devServerLogsTool: DevServerLogsToolCard,
                ...cards,
              },
              Fallback: ToolFallback,
            },
          }}
        />
        <MessageError />
      </div>

      {/* No reload, edit or branches: each would send a message to the agent again. */}
      <div className="aui-assistant-message-footer mt-1 ml-2 flex">
        <AssistantActionBar />
      </div>
    </MessagePrimitive.Root>
  );
};

const AssistantActionBar: FC = () => {
  return (
    <ActionBarPrimitive.Root
      hideWhenRunning
      autohide="not-last"
      autohideFloat="single-branch"
      className="aui-assistant-action-bar-root col-start-3 row-start-2 -ml-1 flex gap-1 text-muted-foreground data-floating:absolute data-floating:rounded-md data-floating:border data-floating:bg-background data-floating:p-1 data-floating:shadow-sm"
    >
      <ActionBarPrimitive.Copy asChild>
        <TooltipIconButton tooltip="Copy">
          <AssistantIf condition={({ message }) => message.isCopied}>
            <CheckIcon />
          </AssistantIf>
          <AssistantIf condition={({ message }) => !message.isCopied}>
            <CopyIcon />
          </AssistantIf>
        </TooltipIconButton>
      </ActionBarPrimitive.Copy>
      <ActionBarMorePrimitive.Root>
        <ActionBarMorePrimitive.Trigger asChild>
          <TooltipIconButton
            tooltip="More"
            className="data-[state=open]:bg-accent"
          >
            <MoreHorizontalIcon />
          </TooltipIconButton>
        </ActionBarMorePrimitive.Trigger>
        <ActionBarMorePrimitive.Content
          side="bottom"
          align="start"
          className="aui-action-bar-more-content z-50 min-w-32 overflow-hidden rounded-md border bg-popover p-1 text-popover-foreground shadow-md"
        >
          <ActionBarPrimitive.ExportMarkdown asChild>
            <ActionBarMorePrimitive.Item className="aui-action-bar-more-item flex cursor-pointer items-center gap-2 rounded-sm px-2 py-1.5 text-sm outline-none select-none hover:bg-accent hover:text-accent-foreground focus:bg-accent focus:text-accent-foreground">
              <DownloadIcon className="size-4" />
              Export as Markdown
            </ActionBarMorePrimitive.Item>
          </ActionBarPrimitive.ExportMarkdown>
        </ActionBarMorePrimitive.Content>
      </ActionBarMorePrimitive.Root>
    </ActionBarPrimitive.Root>
  );
};

const UserMessage: FC = () => {
  return (
    <MessagePrimitive.Root
      className="aui-user-message-root mx-auto group-data-[chat-align=left]/chat:ml-0 grid w-full max-w-(--thread-max-width) animate-in auto-rows-auto grid-cols-[minmax(72px,1fr)_auto] content-start gap-y-2 px-2 py-3 duration-150 fade-in slide-in-from-bottom-1 [&:where(>*)]:col-start-2"
      data-role="user"
    >
      <UserMessageAttachments />

      <div className="aui-user-message-content-wrapper relative col-start-2 min-w-0">
        <div className="aui-user-message-content rounded-2xl bg-muted px-3.5 py-2 text-sm wrap-break-word text-foreground">
          <MessagePrimitive.Parts />
        </div>
      </div>

    </MessagePrimitive.Root>
  );
};

const UserActionBar: FC = () => {
  return (
    <ActionBarPrimitive.Root
      hideWhenRunning
      autohide="not-last"
      className="aui-user-action-bar-root flex flex-col items-end"
    >
      <ActionBarPrimitive.Edit asChild>
        <TooltipIconButton tooltip="Edit" className="aui-user-action-edit p-4">
          <PencilIcon />
        </TooltipIconButton>
      </ActionBarPrimitive.Edit>
    </ActionBarPrimitive.Root>
  );
};

const EditComposer: FC = () => {
  return (
    <MessagePrimitive.Root className="aui-edit-composer-wrapper mx-auto group-data-[chat-align=left]/chat:ml-0 flex w-full max-w-(--thread-max-width) flex-col px-2 py-3">
      <ComposerPrimitive.Root className="aui-edit-composer-root ml-auto flex w-full max-w-[85%] flex-col rounded-2xl bg-muted">
        <ComposerPrimitive.Input
          className="aui-edit-composer-input min-h-14 w-full resize-none bg-transparent p-4 text-sm text-foreground outline-none"
          autoFocus
        />
        <div className="aui-edit-composer-footer mx-3 mb-3 flex items-center gap-2 self-end">
          <ComposerPrimitive.Cancel asChild>
            <Button variant="ghost" size="sm">
              Cancel
            </Button>
          </ComposerPrimitive.Cancel>
          <ComposerPrimitive.Send asChild>
            <Button size="sm">Update</Button>
          </ComposerPrimitive.Send>
        </div>
      </ComposerPrimitive.Root>
    </MessagePrimitive.Root>
  );
};

const BranchPicker: FC<BranchPickerPrimitive.Root.Props> = ({
  className,
  ...rest
}) => {
  return (
    <BranchPickerPrimitive.Root
      hideWhenSingleBranch
      className={cn(
        "aui-branch-picker-root mr-2 -ml-2 inline-flex items-center text-xs text-muted-foreground",
        className,
      )}
      {...rest}
    >
      <BranchPickerPrimitive.Previous asChild>
        <TooltipIconButton tooltip="Previous">
          <ChevronLeftIcon />
        </TooltipIconButton>
      </BranchPickerPrimitive.Previous>
      <span className="aui-branch-picker-state font-medium">
        <BranchPickerPrimitive.Number /> / <BranchPickerPrimitive.Count />
      </span>
      <BranchPickerPrimitive.Next asChild>
        <TooltipIconButton tooltip="Next">
          <ChevronRightIcon />
        </TooltipIconButton>
      </BranchPickerPrimitive.Next>
    </BranchPickerPrimitive.Root>
  );
};
