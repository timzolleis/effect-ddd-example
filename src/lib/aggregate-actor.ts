// Spike: an Aggregate run as a Shem actor. The aggregate is the source of truth; this derives the actor from it:
// one method per command (ArchiveAbsenceCommand → archive), each typed from the command's input and errors, plus get.
// A turn is narrow → decide → evolve; the new state, its projection, its event and any timer change are saved together.
// Schedules turn time into system commands: a timer set from the state, decided with now = the time it was set for.
import { DateTime, Exit, Result, Schema } from "effect"
import { Actor, Call, Fn, Timer } from "shem"
import type { Sig } from "shem/internal/function"
import type { Aggregate, CommandContract } from "./aggregate.ts"

type AnyAggregate = {
  readonly name: string
  readonly states: { readonly [Tag in string]: { readonly Type: Tagged } }
  readonly events: { readonly [Tag in string]: { readonly Type: Tagged } }
  readonly "~registrations"?: unknown
}
type Tagged = { readonly _tag: string }
type Simplify<Type> = { [Key in keyof Type]: Type[Key] } & {}
// What Shem reads a part's type from
type Part<Type> = Fn.PureSchema & { readonly Type: Type }
// An error a missing or existing actor answers: built from the key's fields it names
type KeyError = Schema.Top & { readonly fields: Schema.Struct.Fields } & (new(fields: never) => Tagged)

type Registrations<A> = Aggregate.Registrations<A>
type CommandTag<A> = keyof Registrations<A> & string
type CommandOf<A, Tag> = Registrations<A>[Tag & keyof Registrations<A>]["command"]
type IsCreate<A, Tag> = [Aggregate.StateOfCommand<A, Tag>] extends [never] ? true : false
type MethodName<Name extends string, Tag> = Tag extends `${infer Verb}${Name}Command` ? Uncapitalize<Verb> : never
type ActorName<A extends AnyAggregate> = Uncapitalize<A["name"]>

type MethodArgument<A, Tag, Key> = Simplify<Omit<CommandOf<A, Tag>, "_tag" | keyof Key> & { readonly now: DateTime.Utc }>
type MethodError<A, Tag, Missing, Exists> = Aggregate.CommandErrors<A, Tag> | (IsCreate<A, Tag> extends true ? Exists : Missing)

export type AggregateMethods<A extends AnyAggregate, Key, Missing, Exists, Scheduled> = Simplify<
  & {
    readonly [Tag in Exclude<CommandTag<A>, Scheduled> as MethodName<A["name"], Tag>]: {
      readonly argument: Part<MethodArgument<A, Tag, Key>>
      readonly error: Part<MethodError<A, Tag, Missing, Exists>>
    }
  }
  & { readonly get: { readonly result: Part<Aggregate.State<A>>; readonly error: Part<Missing> } }
>

export type AggregateDefinition<A extends AnyAggregate, Key, Missing, Exists, Scheduled> =
  Actor.Definition<ActorName<A>, Key, AggregateMethods<A, Key, Missing, Exists, Scheduled>>

/** Writes the read model: the state at a revision. Delivery is at least once and unordered: keep the highest revision. */
export type ProjectFn<A extends AnyAggregate> =
  Fn.Fn<Sig<`${ActorName<A>}.project`, "", { readonly revision: number; readonly state: Aggregate.State<A> }, void, never, never, never>>
/** Delivers an event, at least once, in no order. */
export type PublishFn<A extends AnyAggregate> =
  Fn.Fn<Sig<`${ActorName<A>}.publish`, "", { readonly event: Aggregate.Event<A> }, void, never, never, never>>

export type AggregateActorState<A extends AnyAggregate, Key> =
  { readonly key: Key; readonly revision: number; readonly state: Aggregate.State<A> | null }

/** A system command decided when the state says it is due: `at` reads the time from the state (none: no timer). */
export type Schedule<A extends AnyAggregate> = {
  readonly command: CommandContract
  readonly at: (state: Aggregate.State<A>) => DateTime.Utc | undefined
}

type Slots<A extends AnyAggregate, Schedules> =
  & { readonly project: ReturnType<typeof Call.one<ProjectFn<A>>>; readonly publish: ReturnType<typeof Call.one<PublishFn<A>>> }
  & { readonly [Name in keyof Schedules]: ReturnType<typeof Call.one<typeof Timer.Sleep>> }

export type AggregateImplementation<A extends AnyAggregate, Key, Missing, Exists, Schedules> = Actor.Implementation<
  AggregateDefinition<A, Key, Missing, Exists, ScheduledTag<Schedules>>,
  AggregateActorState<A, Key>,
  Slots<A, Schedules>
>
type ScheduledTag<Schedules> = { [Name in keyof Schedules]: Schedules[Name] extends { readonly command: { readonly Type: { readonly _tag: infer Tag } } } ? Tag : never }[keyof Schedules]

// ── runtime: untyped, as aggregate.ts's is; the types above are the surface ──

type Untyped = any
const uncapitalize = (name: string) => `${name.charAt(0).toLowerCase()}${name.slice(1)}`
const pick = (record: Record<string, unknown>, keys: ReadonlyArray<string>) =>
  Object.fromEntries(keys.filter((key) => key in record).map((key) => [key, record[key]]))
const tagOf = (schema: Untyped): string => schema.fields._tag.schema.literal
const isRefusal = (errorClass: Untyped) => typeof errorClass === "function" && "refuses" in errorClass
const unique = <T>(items: ReadonlyArray<T>) => [...new Set(items)]
const sameTime = (a: DateTime.Utc | undefined, b: DateTime.Utc | undefined) =>
  a === undefined || b === undefined ? a === b : DateTime.toEpochMillis(a) === DateTime.toEpochMillis(b)

export const AggregateActor = {
  make: <
    A extends AnyAggregate,
    const KeyFields extends Schema.Struct.Fields,
    Missing extends KeyError,
    Exists extends KeyError,
    const Schedules extends { readonly [name: string]: Schedule<A> } = {},
  >(
    aggregate: A,
    options: {
      /** The actor's key, one actor per value. A create command's fields of the same name are taken from it. */
      readonly key: KeyFields
      /** Answered by every command but a create when the actor holds no state yet, and by get. */
      readonly notFound: Missing
      /** Answered by a create when the actor already holds a state. */
      readonly alreadyExists: Exists
      readonly schedules?: { readonly [Name in keyof Schedules]: Schedules[Name] & Schedule<A> }
    },
  ) => {
    type Key = Schema.Struct<KeyFields>["Type"]
    const agg = aggregate as Untyped
    const actorName = uncapitalize(agg.name)
    const stateArgument = uncapitalize(agg.name)
    const keyNames = Object.keys(options.key)
    const schedules = Object.entries(options.schedules ?? {}) as ReadonlyArray<[string, Schedule<A>]>
    const scheduledTags = new Set(schedules.map(([, schedule]) => tagOf(schedule.command)))
    const methodName = (tag: string) => uncapitalize(tag.slice(0, -`${agg.name}Command`.length))
    const keyError = (ErrorClass: Untyped, key: Record<string, unknown>) => new ErrorClass(pick(key, Object.keys(ErrorClass.fields)))

    const StateSchema = Schema.Union(Object.values(agg.states) as Array<Schema.Top>)
    const project = (Fn.define as Untyped)(`${actorName}.project`, { argument: { revision: Schema.Number, state: StateSchema } }) as unknown as ProjectFn<A>
    const publish = (Fn.define as Untyped)(`${actorName}.publish`, { argument: { event: Schema.Union(Object.values(agg.events) as Array<Schema.Top>) } }) as unknown as PublishFn<A>

    // A command's errors: its rejects, the refusals of the states it doesn't accept, and not-found or already-exists.
    const errorsOf = (tag: string) => {
      const contract = agg.commands[tag]
      const accepts: ReadonlyArray<string> = agg.accepts[tag]
      const refusals = accepts.includes("initial") ? [options.alreadyExists] : [
        options.notFound,
        ...Object.keys(agg.states).filter((stateTag) => !accepts.includes(stateTag)).map((stateTag) =>
          contract.rejects.find((error: Untyped) => isRefusal(error) && error.refuses.includes(stateTag))
          ?? agg.refused.find((error: Untyped) => error.refuses.includes(stateTag))),
      ]
      return Schema.Union(unique([...contract.rejects.filter((error: Untyped) => !isRefusal(error)), ...refusals]))
    }
    const argumentOf = (tag: string) => {
      const { _tag, ...fields } = agg.commands[tag].fields
      return Schema.Struct({ ...Object.fromEntries(Object.entries(fields).filter(([name]) => !keyNames.includes(name))), now: Schema.DateTimeUtc })
    }
    const commandTags = Object.keys(agg.commands).filter((tag) => !scheduledTags.has(tag))
    const definition = (Actor.define as Untyped)(actorName, {
      make: options.key,
      methods: {
        ...Object.fromEntries(commandTags.map((tag) => [methodName(tag), { argument: argumentOf(tag), error: errorsOf(tag) }])),
        get: { result: StateSchema, error: options.notFound },
      },
    }) as AggregateDefinition<A, Key, InstanceType<Missing>, InstanceType<Exists>, ScheduledTag<Schedules>>

    type ActorState = { readonly key: Record<string, unknown>; readonly revision: number; readonly state: Tagged | null }

    // narrow → decide → evolve. Fails with the command's typed error; succeeds with the event and the next state.
    const decideCommand = (current: ActorState, contract: Untyped, fields: Record<string, unknown>, now: DateTime.Utc) => {
      const command = contract.make({ ...pick(current.key, Object.keys(contract.fields)), ...fields })
      const tag = tagOf(contract)
      const asResult = (decision: Untyped) => (Result.isResult(decision) ? decision : Result.succeed(decision)) as Result.Result<Tagged, unknown>
      if (agg.accepts[tag].includes("initial")) {
        if (current.state !== null) return Result.fail(keyError(options.alreadyExists, current.key))
        return Result.map(asResult(agg.decide({ command, now })), (event) => ({ event, next: agg.evolve({ event }) as Tagged }))
      }
      if (current.state === null) return Result.fail(keyError(options.notFound, current.key))
      return Result.flatMap(agg.narrow(contract, current.state) as Result.Result<Tagged, unknown>, (state) =>
        Result.map(asResult(agg.decide({ [stateArgument]: state, command, now })), (event) =>
          ({ event, next: agg.evolve({ [stateArgument]: state, event }) as Tagged })))
    }

    // The turn's outputs for an applied event: the state, its projection, its event, and each schedule whose time moved.
    const applyTurn = (ctx: Untyped, current: ActorState, event: Tagged, next: Tagged, now: DateTime.Utc, answer: ReadonlyArray<unknown>) => {
      const revision = current.revision + 1
      const timers = schedules.flatMap(([name, schedule]) => {
        const before = current.state === null ? undefined : schedule.at(current.state as Aggregate.State<A>)
        const after = schedule.at(next as Aggregate.State<A>)
        if (sameTime(before, after)) return []
        if (after !== undefined) {
          // a request on a one-slot replaces its open timer
          return [ctx.request[name]({ millis: Math.max(0, DateTime.toEpochMillis(after) - DateTime.toEpochMillis(now)) })]
        }
        return ctx.calls[name] === undefined ? [] : [ctx.interrupt(ctx.calls[name])]
      })
      return {
        state: { ...current, revision, state: next },
        do: [ctx.trigger.project({ revision, state: next }), ctx.trigger.publish({ event }), ...timers, ...answer],
      }
    }

    const methodHandler = (tag: string) => (ctx: Untyped) => {
      const { now, ...fields } = ctx.argument
      return Result.match(decideCommand(ctx.state, agg.commands[tag], fields, now), {
        onFailure: (error) => [ctx.fail(error)],
        onSuccess: ({ event, next }) => applyTurn(ctx, ctx.state, event, next, now, [ctx.succeed()]),
      })
    }

    // A timer ended: decide its command at the time the state names. Interrupted (rescheduled, cancelled) or no longer
    // due: nothing. A refusal is the domain saying no: nothing changes.
    const timerHandler = (schedule: Schedule<A>) => (ctx: Untyped) => {
      if (!Exit.isSuccess(ctx.response) || ctx.state.state === null) return undefined
      const at = schedule.at(ctx.state.state)
      if (at === undefined) return undefined
      return Result.match(decideCommand(ctx.state, schedule.command, {}, at), {
        onFailure: () => undefined,
        onSuccess: ({ event, next }) => applyTurn(ctx, ctx.state, event, next, at, []),
      })
    }

    const implementation = (Actor.implement as Untyped)(definition)({
      state: Schema.Struct({ key: Schema.Struct(options.key), revision: Schema.Number, state: Schema.NullOr(StateSchema) }),
      calls: {
        project: Call.one(project as Untyped), publish: Call.one(publish as Untyped),
        ...Object.fromEntries(schedules.map(([name]) => [name, Call.one(Timer.Sleep)])),
      },
      on: {
        start: ({ argument }: Untyped) => ({ state: { key: argument, revision: 0, state: null } }),
        ...(schedules.length === 0 ? {} : { response: Object.fromEntries(schedules.map(([name, schedule]) => [name, timerHandler(schedule)])) }),
      },
      methods: {
        ...Object.fromEntries(commandTags.map((tag) => [methodName(tag), methodHandler(tag)])),
        get: (ctx: Untyped) => ctx.state.state === null ? [ctx.fail(keyError(options.notFound, ctx.state.key))] : [ctx.succeed(ctx.state.state)],
      },
    }) as AggregateImplementation<A, Key, InstanceType<Missing>, InstanceType<Exists>, Schedules>

    return { definition, implementation, project, publish }
  },
}
