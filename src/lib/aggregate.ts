import type { Cause, DateTime, SchemaAST } from "effect"
import { Result, Schema } from "effect"

type Tagged = { readonly _tag: string }
// the runtime reads a schema's tag from its _tag field: TaggedStruct, Struct, Opaque and the classes have one, a transformed schema does not
type TagField = { readonly fields: { readonly _tag: { readonly ast: SchemaAST.Literal } } }
type AnySchemasByTag = { readonly [Tag in string]: { readonly Type: Tagged } }
type SchemasByTag<Schemas> = {
  readonly [Tag in keyof Schemas]: Schema.Top & TagField & { readonly Type: { readonly _tag: Tag & string } }
}
type TypeUnion<Schemas extends AnySchemasByTag> = Schemas[keyof Schemas]["Type"]
type StateFields<State> = State extends unknown ? Omit<State, "_tag"> : never
type StateArgument<Name extends string, State> = { readonly [Key in Uncapitalize<Name>]: State }
type Now = { readonly now: DateTime.Utc }
type EventSchema = Schema.Top & TagField & { readonly Type: Tagged }
type Simplify<Type> = { [Key in keyof Type]: Type[Key] } & {}
type ReturnOf<Handler> = Handler extends (input: never) => infer Result ? Result : never

type ErrorClass = abstract new(...args: never) => Tagged
type InstanceOf<Class> = Class extends abstract new(...args: never) => infer Instance ? Instance : never
type TagOfSchema<StateSchema> = StateSchema extends { readonly Type: { readonly _tag: infer Tag } } ? Tag : never
type StateSchemaEntry = TagField & { readonly Type: Tagged }
type NonEmptyStateSchemas = readonly [StateSchemaEntry, ...ReadonlyArray<StateSchemaEntry>]

// invariant in Tag: as a plain ReadonlyArray, a refusal of one state would pass for a same-tagged refusal of two
type RefusedStateTags<Tag> = ReadonlyArray<Tag> & { readonly "~invariant"?: (tag: Tag) => Tag }
type AnyRefusal = ErrorClass & { readonly refuses: ReadonlyArray<string>; readonly refusalFields: ReadonlyArray<string> }
type NotRefusal<Class> = Class extends AnyRefusal ? never : Class
type RefusalOf<Class> = Class extends AnyRefusal ? Class : never
type RefusalRefusing<Classes, StateTag> = Classes extends AnyRefusal ? StateTag extends Classes["refuses"][number] ? Classes : never : never

type FieldNamesOfEvery<StateSchemas extends NonEmptyStateSchemas> = keyof StateFields<StateSchemas[number]["Type"]> extends infer FieldName
  ? FieldName extends keyof StateSchemas[number]["Type"] ? FieldName : never
  : never
type FieldsNotOnEveryState<Fields, StateSchemas extends NonEmptyStateSchemas> = Exclude<keyof Fields, FieldNamesOfEvery<StateSchemas>>
// narrow copies each field from the state into the refusal's constructor, which checks it against the field's schema
type FieldsOfOtherTypes<Fields extends Schema.Struct.Fields, StateSchemas extends NonEmptyStateSchemas> = {
  [FieldName in keyof Fields & FieldNamesOfEvery<StateSchemas>]: [StateSchemas[number]["Type"][FieldName]] extends [Fields[FieldName]["Type"]] ? never
    : FieldName
}[keyof Fields & FieldNamesOfEvery<StateSchemas>]
type OnlyFieldsOfEveryState<Fields extends Schema.Struct.Fields, StateSchemas extends NonEmptyStateSchemas> =
  & ([FieldsNotOnEveryState<Fields, StateSchemas>] extends [never] ? unknown
    : { readonly "fields not on every refused state": FieldsNotOnEveryState<Fields, StateSchemas> })
  & ([FieldsOfOtherTypes<Fields, StateSchemas>] extends [never] ? unknown
    : { readonly "fields a refused state holds as another type": FieldsOfOtherTypes<Fields, StateSchemas> })

export type CommandContract = Schema.Top & {
  readonly Type: Tagged
  readonly event: EventSchema
  readonly rejects: ReadonlyArray<ErrorClass>
}
type CommandContractsByTag<Commands> = { readonly [Tag in keyof Commands]: CommandContract & { readonly Type: { readonly _tag: Tag & string } } }
type RuleErrorTags<Contract extends CommandContract> = InstanceOf<NotRefusal<Contract["rejects"][number]>>["_tag"]

type From<States extends AnySchemasByTag> = readonly [States[keyof States], ...ReadonlyArray<States[keyof States]>]
type StateOfFrom<FromStates> = FromStates extends ReadonlyArray<infer Entry> ? Entry extends { readonly Type: infer State } ? State : never
  : never
type StateWithTag<State, Tag> = Extract<State, { readonly _tag: Tag }>

type IsUnion<Type, Whole = Type> = Type extends unknown ? [Whole] extends [Type] ? false : true : never
type TagOfEntry<Entry> = Entry extends { readonly Type: { readonly _tag: infer Tag } } ? Tag
  : Entry extends abstract new(...args: never) => { readonly _tag: infer Tag } ? Tag
  : never
type CanBeSeveral<Entry> = true extends IsUnion<Entry> | IsUnion<TagOfEntry<Entry>> ? true : string extends TagOfEntry<Entry> ? true : false
type TagsOfAmbiguousEntries<List extends ReadonlyArray<unknown>> = {
  [Index in keyof List]: CanBeSeveral<List[Index]> extends true ? TagOfEntry<List[Index]> : never
}[number]
type LiteralListProblem<Problem extends string, Tags> = { readonly [Key in Problem]: Tags }
type OnlyLiteralList<List extends ReadonlyArray<unknown>, Argument extends string, Entries extends string> =
  true extends IsUnion<List> ? LiteralListProblem<`${Argument} is one of several lists`, TagOfEntry<List[number]>>
  : true extends IsUnion<List["length"]> | (number extends List["length"] ? true : false)
    ? LiteralListProblem<`${Argument} can hold fewer ${Entries} than its type names`, TagOfEntry<List[number]>>
  : [TagsOfAmbiguousEntries<List>] extends [never] ? unknown
  : LiteralListProblem<`${Argument} entries that can be more than one of the ${Entries}`, TagsOfAmbiguousEntries<List>>
// a value of a union type is one of its members at runtime, while the types would hand on all of them
type OnlyOne<Value, Problem extends string> = CanBeSeveral<Value> extends true ? { readonly [Key in Problem]: TagOfEntry<Value> | TagOf<Value> } : unknown
type OnlyOneName<Name extends string> = true extends IsUnion<Name> | ({} extends Record<Name, true> ? true : false)
  ? { readonly "name can be more than one string": Name }
  : unknown

type ChangedFields<State> = StateFields<State> & { readonly _tag?: never }
type EvolveHandler<Name extends string, States extends AnySchemasByTag, State, Event> = (
  input: StateArgument<Name, StateFields<State>> & { readonly event: Event },
) => TypeUnion<States> | ChangedFields<State>
type EvolveOf<Name extends string, States extends AnySchemasByTag, State extends Tagged, Event> =
  | EvolveHandler<Name, States, State, Event>
  | { readonly [Tag in State["_tag"]]: EvolveHandler<Name, States, StateWithTag<State, Tag>, Event> }

type KeysOfEvery<Type> = Type extends unknown ? keyof Type : never
type ReturnsOfEvolve<Evolve> = Evolve extends (input: never) => infer Next ? Next
  : { [StateTag in keyof Evolve]: ReturnOf<Evolve[StateTag]> }[keyof Evolve]
type FieldsNoStateHas<Evolve, State> = Exclude<KeysOfEvery<Exclude<ReturnsOfEvolve<Evolve>, Tagged>>, KeysOfEvery<State>>
type OnlyFieldsOfTheState<Evolve, State> = [FieldsNoStateHas<Evolve, State>] extends [never] ? unknown
  : { readonly "fields the state does not have": FieldsNoStateHas<Evolve, State> }

type DecisionErrorTags<Decision> = Decision extends Result.Failure<unknown, infer Error> ? Error extends Tagged ? Error["_tag"] : "an error without a _tag"
  : never
type ErrorsDecideAddsTo<Entry extends AnyRegistrations[string]> = Exclude<DecisionErrorTags<Entry["decision"]>, RuleErrorTags<Entry["contract"]>>
type ErrorsDecideNeverReturns<Entry extends AnyRegistrations[string]> = Exclude<RuleErrorTags<Entry["contract"]>, DecisionErrorTags<Entry["decision"]>>
type CommandTagsWhoseRejectsDiffer<Registrations extends AnyRegistrations> = {
  [CommandTag in keyof Registrations]: [ErrorsDecideAddsTo<Registrations[CommandTag]> | ErrorsDecideNeverReturns<Registrations[CommandTag]>] extends [never]
    ? never
    : CommandTag
}[keyof Registrations]
type RejectsDifferences<Registrations extends AnyRegistrations> = {
  readonly [CommandTag in CommandTagsWhoseRejectsDiffer<Registrations>]: {
    readonly "decide returns, rejects lacks": ErrorsDecideAddsTo<Registrations[CommandTag]>
    readonly "rejects lists, decide never returns": ErrorsDecideNeverReturns<Registrations[CommandTag]>
  }
}

type OverriddenAcceptedTags<Entry extends AnyRegistrations[string]> = Extract<
  RefusalOf<Entry["contract"]["rejects"][number]>["refuses"][number],
  TagOf<Entry["state"]>
>
type CommandTagsRefusingAcceptedStates<Registrations extends AnyRegistrations> = {
  [CommandTag in keyof Registrations]: [OverriddenAcceptedTags<Registrations[CommandTag]>] extends [never] ? never : CommandTag
}[keyof Registrations]

type Registration<State, Contract, Event, Decision, Evolve> = {
  readonly state: State
  readonly contract: Contract
  readonly command: Contract extends { readonly Type: infer Command } ? Command : never
  readonly event: Event
  readonly decision: Decision
  readonly evolve: Evolve
}
type AnyRegistrations = { readonly [CommandTag in string]: Registration<unknown, CommandContract, Tagged, unknown, unknown> }
type Registered<Registrations extends AnyRegistrations, Contract extends CommandContract, State, Decision, Evolve> = Simplify<
  & Registrations
  & { readonly [Tag in Contract["Type"]["_tag"]]: Registration<State, Contract, Contract["event"]["Type"], Decision, Evolve> }
>

type TagOf<State> = State extends Tagged ? State["_tag"] : never
type TagsOfNext<Next, StateTag> = Next extends Tagged ? Next["_tag"] : StateTag
type NextTagsOfState<Evolve, StateTag> = Evolve extends (input: never) => infer Next ? TagsOfNext<Next, StateTag>
  : TagsOfNext<ReturnOf<Evolve[StateTag & keyof Evolve]>, StateTag>
type NextTags<Evolve, StateTag> = [StateTag] extends [never] ? TagsOfNext<ReturnOf<Evolve>, never>
  : StateTag extends unknown ? NextTagsOfState<Evolve, StateTag>
  : never

type CommandUnion<Registrations extends AnyRegistrations> = Registrations[keyof Registrations]["command"]
type EventUnion<Registrations extends AnyRegistrations> = Registrations[keyof Registrations]["event"]
type RegistrationOf<Registrations extends AnyRegistrations, CommandTag> = Registrations[CommandTag & keyof Registrations]
type RegistrationOfEvent<Registrations extends AnyRegistrations, EventTag> = {
  [CommandTag in keyof Registrations]: Registrations[CommandTag]["event"] extends { readonly _tag: EventTag } ? Registrations[CommandTag] : never
}[keyof Registrations]
type NoStateArgument<Name extends string> = { readonly [Key in Uncapitalize<Name>]?: never }
type StateInput<Name extends string, State> = [State] extends [never] ? NoStateArgument<Name> : StateArgument<Name, State>
type ContractsOnStates<Registrations extends AnyRegistrations> = {
  [CommandTag in keyof Registrations]: [Registrations[CommandTag]["state"]] extends [never] ? never : Registrations[CommandTag]["contract"]
}[keyof Registrations]

type RefusalForState<Rejects, Refused extends ReadonlyArray<AnyRefusal>, StateTag> = [RefusalRefusing<Rejects, StateTag>] extends [never]
  ? RefusalRefusing<Refused[number], StateTag>
  : RefusalRefusing<Rejects, StateTag>
type RefusalOfRegistration<States extends AnySchemasByTag, Refused extends ReadonlyArray<AnyRefusal>, Entry extends AnyRegistrations[string]> = {
  [StateTag in Exclude<keyof States, TagOf<Entry["state"]>>]: InstanceOf<RefusalForState<Entry["contract"]["rejects"][number], Refused, StateTag>>
}[Exclude<keyof States, TagOf<Entry["state"]>>]

type RefusalsRefusing<Refused, StateTag> = Refused extends readonly [infer Head, ...infer Rest]
  ? [...(Head extends AnyRefusal ? StateTag extends Head["refuses"][number] ? [Head] : [] : []), ...RefusalsRefusing<Rest, StateTag>]
  : []
type StateTagsRefusedTwice<States, Refused> = {
  [StateTag in keyof States]: RefusalsRefusing<Refused, StateTag>["length"] extends 0 | 1 ? never : StateTag
}[keyof States]
type StateTagsSomeCommandLeavesOut<States, Registrations extends AnyRegistrations> = {
  [CommandTag in keyof Registrations]: [Registrations[CommandTag]["state"]] extends [never] ? never
    : Exclude<keyof States, TagOf<Registrations[CommandTag]["state"]>>
}[keyof Registrations]
type UnrefusedStateTags<States, Refused extends ReadonlyArray<AnyRefusal>, Registrations extends AnyRegistrations> = Exclude<
  StateTagsSomeCommandLeavesOut<States, Registrations>,
  Refused[number]["refuses"][number]
>
type StateTagsRefusedButAlwaysAccepted<States, Commands, Refused extends ReadonlyArray<AnyRefusal>, Registrations extends AnyRegistrations> =
  [Exclude<keyof Commands, keyof Registrations>] extends [never]
    ? Extract<Exclude<keyof States, StateTagsSomeCommandLeavesOut<States, Registrations>>, Refused[number]["refuses"][number]>
    : never

type UnreachableStateTags<States, Registrations extends AnyRegistrations> = Exclude<
  keyof States,
  { [CommandTag in keyof Registrations]: NextTags<Registrations[CommandTag]["evolve"], TagOf<Registrations[CommandTag]["state"]>> }[keyof Registrations]
>
type CommandTagsDecidingSameEvent<Registrations extends AnyRegistrations> = {
  [CommandTag in keyof Registrations]: Registrations[CommandTag]["event"]["_tag"] extends
    Registrations[Exclude<keyof Registrations, CommandTag>]["event"]["_tag"] ? CommandTag : never
}[keyof Registrations]
type BuildProblems<States, Commands, Refused extends ReadonlyArray<AnyRefusal>, Registrations extends AnyRegistrations> =
  & ([Exclude<keyof Commands, keyof Registrations>] extends [never] ? {}
    : { readonly "commands without .create or .on": Exclude<keyof Commands, keyof Registrations> })
  & ([UnreachableStateTags<States, Registrations>] extends [never] ? {}
    : { readonly "states that no evolve returns": UnreachableStateTags<States, Registrations> })
  & ([CommandTagsDecidingSameEvent<Registrations>] extends [never] ? {}
    : { readonly "commands that decide the same event, so replay cannot tell their evolves apart": CommandTagsDecidingSameEvent<Registrations> })
  & ([UnrefusedStateTags<States, Refused, Registrations>] extends [never] ? {}
    : { readonly "states without a refusal in refused": UnrefusedStateTags<States, Refused, Registrations> })
  & ([StateTagsRefusedButAlwaysAccepted<States, Commands, Refused, Registrations>] extends [never] ? {}
    : { readonly "refusals for states every command accepts": StateTagsRefusedButAlwaysAccepted<States, Commands, Refused, Registrations> })
  & ([StateTagsRefusedTwice<States, Refused>] extends [never] ? {}
    : { readonly "states with two refusals in refused": StateTagsRefusedTwice<States, Refused> })
  & ([CommandTagsWhoseRejectsDiffer<Registrations>] extends [never] ? {}
    : { readonly "commands whose decide errors differ from their rejects": RejectsDifferences<Registrations> })
  & ([CommandTagsRefusingAcceptedStates<Registrations>] extends [never] ? {}
    : { readonly "commands whose rejects refuse a state they accept": CommandTagsRefusingAcceptedStates<Registrations> })
type BuildThis<States, Commands, Refused extends ReadonlyArray<AnyRefusal>, Registrations extends AnyRegistrations> =
  {} extends BuildProblems<States, Commands, Refused, Registrations> ? unknown : Simplify<BuildProblems<States, Commands, Refused, Registrations>>

export type Aggregate<
  Name extends string,
  States extends AnySchemasByTag,
  Commands extends AnySchemasByTag,
  Refused extends ReadonlyArray<AnyRefusal>,
  Registrations extends AnyRegistrations,
> = {
  readonly name: Name
  readonly states: States
  readonly commands: Commands
  readonly refused: Refused
  readonly events: {
    readonly [Tag in EventUnion<Registrations>["_tag"]]: RegistrationOfEvent<Registrations, Tag>["contract"]["event"]
  }
  readonly narrow: <Contract extends ContractsOnStates<Registrations>>(
    command: Contract,
    state: TypeUnion<States>,
  ) => Result.Result<
    RegistrationOf<Registrations, Contract["Type"]["_tag"]>["state"],
    RefusalOfRegistration<States, Refused, RegistrationOf<Registrations, Contract["Type"]["_tag"]>>
  >
  readonly decide: <Command extends CommandUnion<Registrations>>(
    input:
      & { readonly command: Command & NoInfer<OnlyOne<Command, "command can be more than one command">> }
      & Now
      & StateInput<Name, RegistrationOf<Registrations, Command["_tag"]>["state"]>,
  ) => RegistrationOf<Registrations, Command["_tag"]>["decision"]
  readonly evolve: <Event extends EventUnion<Registrations>, State extends RegistrationOfEvent<Registrations, Event["_tag"]>["state"] = never>(
    input:
      & { readonly event: Event & NoInfer<OnlyOne<Event, "event can be more than one event">> }
      & ([RegistrationOfEvent<Registrations, Event["_tag"]>["state"]] extends [never] ? NoStateArgument<Name> : StateArgument<Name, State>),
  ) => Extract<TypeUnion<States>, { readonly _tag: NextTags<RegistrationOfEvent<Registrations, Event["_tag"]>["evolve"], TagOf<State>> }>
}

export declare namespace Aggregate {
  export type State<Self extends { readonly states: AnySchemasByTag }> = TypeUnion<Self["states"]>
  export type Event<Self extends { readonly events: AnySchemasByTag }> = TypeUnion<Self["events"]>
}

type DecisionOf<Contract extends CommandContract> = Contract["event"]["Type"] | Result.Result<Contract["event"]["Type"], unknown>

export type AggregateBuilder<
  Name extends string,
  States extends AnySchemasByTag,
  Commands extends AnySchemasByTag,
  Refused extends ReadonlyArray<AnyRefusal>,
  Registrations extends AnyRegistrations,
> = {
  readonly create: <
    Contract extends Commands[Exclude<keyof Commands, keyof Registrations>] & CommandContract,
    Decide extends (input: { readonly command: Contract["Type"] } & Now) => DecisionOf<Contract>,
    Next extends TypeUnion<States>,
  >(
    command: Contract,
    handlers: {
      readonly decide: Decide
      readonly evolve: (input: { readonly event: Contract["event"]["Type"] }) => Next
    },
  ) => AggregateBuilder<Name, States, Commands, Refused, Registered<Registrations, Contract, never, ReturnOf<Decide>, (input: never) => Next>>
  readonly on: <
    const FromStates extends From<States>,
    Contract extends Commands[Exclude<keyof Commands, keyof Registrations>] & CommandContract,
    Decide extends (input: StateArgument<Name, StateOfFrom<FromStates>> & { readonly command: Contract["Type"] } & Now) => DecisionOf<Contract>,
    Evolve extends EvolveOf<Name, States, StateOfFrom<FromStates>, Contract["event"]["Type"]>,
  >(
    from: FromStates & NoInfer<OnlyLiteralList<FromStates, "from", "states">>,
    command: Contract,
    handlers: {
      readonly decide: Decide
      readonly evolve: Evolve & NoInfer<OnlyFieldsOfTheState<Evolve, StateOfFrom<FromStates>>>
    },
  ) => AggregateBuilder<Name, States, Commands, Refused, Registered<Registrations, Contract, StateOfFrom<FromStates>, ReturnOf<Decide>, Evolve>>
  readonly build: (this: BuildThis<States, Commands, Refused, Registrations>) => Aggregate<Name, States, Commands, Refused, Registrations>
}

type UntypedHandler = (input: object) => object
type UntypedHandlers = {
  readonly decide: UntypedHandler
  readonly evolve: UntypedHandler | { readonly [StateTag in string]?: UntypedHandler }
}
type UntypedRefusal = new(fields: object) => Tagged
type UntypedContract = { readonly event: unknown; readonly rejects: ReadonlyArray<unknown> }
type UntypedRegistration = UntypedHandlers & {
  // undefined for .create: it accepts no state, so no state tag can collide with it
  readonly fromStateTags: ReadonlyArray<string> | undefined
  readonly commandTag: string
  readonly eventTag: string
  readonly contract: UntypedContract
}
type StateSchema = { readonly make: (fields: object) => Tagged }

const tagOfSchema = (schema: unknown) => String((schema as TagField).fields._tag.ast.literal)
const accepts = (registration: UntypedRegistration, state: Tagged | undefined) =>
  state === undefined ? registration.fromStateTags === undefined : registration.fromStateTags?.includes(state._tag) === true
const isRefusal = (errorClass: unknown): errorClass is UntypedRefusal & Pick<AnyRefusal, "refuses" | "refusalFields"> =>
  typeof errorClass === "function" && "refuses" in errorClass && "refusalFields" in errorClass

const builderOf = (
  name: string,
  definition: { readonly states: object; readonly commands: object; readonly refused: ReadonlyArray<unknown> },
  registrations: ReadonlyArray<UntypedRegistration>,
): object => {
  const stateArgumentName = `${name.charAt(0).toLowerCase()}${name.slice(1)}`
  const register = (fromStateTags: ReadonlyArray<string> | undefined, command: unknown, handlers: UntypedHandlers) => {
    const contract = command as UntypedContract
    return builderOf(name, definition, [
      ...registrations,
      { ...handlers, fromStateTags, contract, commandTag: tagOfSchema(command), eventTag: tagOfSchema(contract.event) },
    ])
  }
  const create = (command: unknown, handlers: UntypedHandlers) => register(undefined, command, handlers)
  const on = (from: ReadonlyArray<unknown>, command: unknown, handlers: UntypedHandlers) => register(from.map(tagOfSchema), command, handlers)

  const build = () => {
    const states = definition.states as { readonly [StateTag in string]: StateSchema }
    const stateOf = (input: object) => (input as { readonly [argument: string]: Tagged | undefined })[stateArgumentName]
    const narrow = (command: unknown, state: Tagged) => {
      const commandTag = tagOfSchema(command)
      const registration = registrations.find((entry) => entry.commandTag === commandTag)
      if (registration?.fromStateTags === undefined) throw new Error(`${name}: ${commandTag} takes no state to narrow`)
      if (accepts(registration, state)) return Result.succeed(state)
      const refusesState = (errorClass: unknown) => isRefusal(errorClass) && errorClass.refuses.includes(state._tag)
      const Refusal = registration.contract.rejects.find(refusesState) ?? definition.refused.find(refusesState)
      if (!isRefusal(Refusal)) throw new Error(`${name}: no refusal for ${state._tag}`)
      const stateFields = state as unknown as { readonly [field: string]: unknown }
      return Result.fail(new Refusal(Object.fromEntries(Refusal.refusalFields.map((field) => [field, stateFields[field]]))))
    }
    const decide = (input: { readonly command: Tagged }) => {
      const state = stateOf(input)
      const registration = registrations.find(({ commandTag }) => commandTag === input.command._tag)
      if (registration === undefined || !accepts(registration, state)) {
        throw new Error(`${name}: ${state?._tag ?? "initial"} does not accept ${input.command._tag}`)
      }
      return registration.decide(input)
    }
    const evolve = (input: { readonly event: Tagged }) => {
      const state = stateOf(input)
      const registration = registrations.find(({ eventTag }) => eventTag === input.event._tag)
      const handler = registration === undefined || !accepts(registration, state) ? undefined
        : typeof registration.evolve === "function" ? registration.evolve
        : state === undefined ? undefined
        : registration.evolve[state._tag]
      if (handler === undefined) throw new Error(`${name}: ${state?._tag ?? "initial"} has no evolve for ${input.event._tag}`)
      if (state === undefined) return handler({ event: input.event })
      const { _tag, ...stateFields } = state
      const next: Partial<Tagged> = handler({ event: input.event, [stateArgumentName]: stateFields })
      // changed fields may carry _tag: undefined where exactOptionalPropertyTypes is off; make fills in the tag
      return next._tag === undefined ? states[_tag]!.make(next) : next
    }
    return {
      name,
      states: definition.states,
      commands: definition.commands,
      refused: definition.refused,
      events: Object.fromEntries(registrations.map(({ eventTag, contract }) => [eventTag, contract.event])),
      narrow,
      decide,
      evolve,
    }
  }
  return { create, on, build }
}

export const Aggregate = {
  make: <
    const Name extends string,
    States extends SchemasByTag<States> & AnySchemasByTag,
    Commands extends CommandContractsByTag<Commands> & AnySchemasByTag,
    const Refused extends ReadonlyArray<AnyRefusal>,
  >(
    name: Name & NoInfer<OnlyOneName<Name>>,
    definition: {
      readonly id: Schema.Top
      readonly states: States
      readonly commands: Commands
      readonly refused: Refused & NoInfer<OnlyLiteralList<Refused, "refused", "refusals">>
    },
  ): AggregateBuilder<Name, States, Commands, Refused, {}> =>
    builderOf(name, definition, []) as AggregateBuilder<Name, States, Commands, Refused, {}>,

  Command: <Self>() =>
  <const Tag extends string, const Input extends Schema.Struct.Fields, Event extends EventSchema, const Rejects extends ReadonlyArray<ErrorClass>>(
    tag: Tag,
    contract: {
      readonly input: Input
      readonly event: Event & NoInfer<OnlyOne<Event, "event can be more than one schema">>
      readonly rejects: Rejects & NoInfer<OnlyLiteralList<Rejects, "rejects", "errors">>
    },
  ): Schema.Opaque<Self, Schema.TaggedStruct<Tag, Input>, {}> & Omit<Schema.TaggedStruct<Tag, Input>, keyof Schema.Top> & {
    readonly event: Event
    readonly rejects: Rejects
  } => Object.assign(Schema.Opaque<Self>()(Schema.TaggedStruct(tag, contract.input)), { event: contract.event, rejects: contract.rejects }),

  Refusal: <Self>() =>
  <const Tag extends string, const Refuses extends NonEmptyStateSchemas, const Fields extends Schema.Struct.Fields>(
    tag: Tag,
    refuses: Refuses & NoInfer<OnlyLiteralList<Refuses, "refuses", "states">>,
    fields: Fields & NoInfer<OnlyFieldsOfEveryState<Fields, Refuses>>,
  ): Schema.Class<Self, Schema.TaggedStruct<Tag, Fields>, Cause.YieldableError> & {
    readonly refuses: RefusedStateTags<TagOfSchema<Refuses[number]>>
    readonly refusalFields: ReadonlyArray<keyof Fields & string>
  } =>
    Object.assign(Schema.TaggedError<Self>()(tag, fields as Fields), {
      refuses: refuses.map(tagOfSchema) as ReadonlyArray<string> as RefusedStateTags<TagOfSchema<Refuses[number]>>,
      refusalFields: Object.keys(fields) as ReadonlyArray<keyof Fields & string>,
    }) as never,
}
