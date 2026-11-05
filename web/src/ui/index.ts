// The component set (docs/DESIGN.md). Screens use only these, plus layout classes from styles/app.css.
export { Button, IconButton, cx } from './Button.tsx';
export { Field, Checkbox, Switch, RadioGroup, Stepper, Segmented, RoleIconPicker } from './Field.tsx';
export { Dialog } from './Dialog.tsx';
export { Tabs, Status, RoleMark, ParticipantDot, Banner, Toast, EmptyState, ClaudeStar, SectionHeader, Card, Tag, ParticipantName, Prose, Collapsible, HelpToggle, HelpPanel, HelpDisclosure, SettingRow, type CardProps, type StatusKind } from './Display.tsx';
export { Icon } from './Icon.tsx';
export { FileIcon } from './FileIcon.tsx';
export { ProjectMark, ProjectIconPicker, projectLookLabel, type ProjectLook } from './ProjectMark.tsx';
export { StateGlyph, TreeTable, type TreeColumn, type TreeRowSpec, type TreeSection } from './Tree.tsx';
export { ChartBox, ChartSlot, LaneGrid, SidePane, PhasePipeline, type ChartTone, type LaneGridColumn, type PipelineStep } from './Chart.tsx';
export { useSidePane } from './useSidePane.ts';
export { LinkButton, RowButton, Chip, OptionCard, Meter, SeriesSwatch, SERIES, CardRow, MetaLine, Twisty, type MeterTone } from './Primitives.tsx';
// Overlays (docs/DESIGN.md → Overlays)
export { Popover, Menu, MenuItem, MenuItemRadio, MenuItemCheckbox, MenuSeparator, MenuGroup, Submenu, PopoverSection, RowContent, Check,
  type TriggerProps } from './overlay/Popover.tsx';
export { Listbox, ListboxView, Select, MultiSelect, ComboboxPopup, listKey, optionText, type ListOption } from './overlay/Listbox.tsx';
export { confirmAction, ConfirmHost } from './overlay/Confirm.tsx';
export { TooltipLayer } from './overlay/Tooltip.tsx';
// The shell's building blocks (docs/DESIGN.md → How to build a stage body)
export { PageHeader, HeaderActivity, CrumbButton, useWidth, ProjectCrumbSlot, HeaderEndSlot, configurePageHeader, type PageHeaderProps, type PageHeaderViews } from './PageHeader.tsx';
export { WidthHandle, type WidthHandleProps } from './WidthHandle.tsx';
export { SplitView, useSplitView, SPLIT_VIEW, type SplitViewProps } from './SplitView.tsx';
export { ChatLayout, OutputBar, OutputChip, useInOutput, useOutputBarWidth, useChatView, setChatView, CHAT_SPLIT, type ChatView, type ChatLayoutProps, type ChipTone } from './ChatLayout.tsx';
