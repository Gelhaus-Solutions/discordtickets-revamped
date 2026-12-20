<script>
	import { onMount } from 'svelte';
	import { page } from '$app/stores';
	import Sortable from 'sortablejs';
	import TextQuestion from './TextQuestion.svelte';
	import MenuQuestion from './MenuQuestion.svelte';
	import ChoiceQuestion from './ChoiceQuestion.svelte';
	import CheckboxQuestion from './CheckboxQuestion.svelte';
	import EntityQuestion from './EntityQuestion.svelte';
	import UploadQuestion from './UploadQuestion.svelte';
	import TextDisplayQuestion from './TextDisplayQuestion.svelte';
	import RatingQuestion from './RatingQuestion.svelte';
	import Required from '../Required.svelte';
	import ErrorBox from '../ErrorBox.svelte';
	import { questionsState } from '../state.svelte.js';
	import { QUESTION_TYPES, applyTypeDefaults, kindOf } from './types.js';

	/**
	 * @typedef {Object} Props
	 * @property {{questions: any[]}} [store] which question list to edit. The
	 *   category page edits two — its ticket questions and its feedback form — so
	 *   this cannot be the module singleton it used to read directly.
	 * @property {?string} [deleteEndpoint] where a saved question is DELETEd from.
	 *   Category questions are rows and are removed out of band; a feedback form
	 *   is a single JSON column, so there is nothing to call and removing one is
	 *   just editing the list. `null` means the latter.
	 * @property {string[]} [types] which question types to offer.
	 */

	/** @type {Props} */
	let { store = questionsState, deleteEndpoint = null, types = null } = $props();
	const qS = $derived(store);

	const offered = $derived(
		types ? QUESTION_TYPES.filter((t) => types.includes(t.value)) : QUESTION_TYPES
	);

	let loading = $state({});
	let failure = $state(null);
	let expanded = $state(null);
	let list = $state();

	/** One editor per kind — several types share one (all four entity pickers). */
	const EDITORS = {
		checkbox: CheckboxQuestion,
		choice: ChoiceQuestion,
		display: TextDisplayQuestion,
		entity: EntityQuestion,
		rating: RatingQuestion,
		select: MenuQuestion,
		text: TextQuestion,
		upload: UploadQuestion
	};

	const hintFor = (type) => QUESTION_TYPES.find((t) => t.value === type)?.hint ?? '';

	onMount(() => {
		Sortable.create(list, {
			animation: 300,
			handle: '.handle',
			dragClass: 'dragged',
			swapThreshold: 0.5,
			dataIdAttr: 'data-id',
			store: {
				get: () => {
					const order = qS.questions.sort((a, b) => a.order - b.order);
					return order;
				},
				set: (sortable) => {
					const order = sortable.toArray();
					order.forEach((id, i) => (qS.questions.find((q) => q.id === id).order = i));
				}
			}
		});
	});

	const del = async (q) => {
		// A question that has been saved as its own row is deleted server-side
		// straight away, because the save payload has no way to say "this one is
		// gone". A feedback question is part of a JSON column that is written
		// whole, so removing it from the list *is* the delete.
		if (q._real !== false && deleteEndpoint) {
			const confirmed = confirm('Are you sure? This will delete all responses.');
			if (!confirmed) return false;
			loading[q.id] = true;
			failure = null;
			try {
				const response = await fetch(`${deleteEndpoint}/${q.id}`, {
					credentials: 'include',
					method: 'DELETE'
				});
				if (!response.ok) {
					failure = await response.json().catch(() => ({ message: response.statusText }));
					return;
				}
			} catch (err) {
				failure = err;
				return;
			} finally {
				loading[q.id] = false;
			}
		}
		const i = qS.questions.findIndex((x) => q.id === x.id);
		qS.questions.splice(i, 1);
	};
</script>

{#if failure}
	<ErrorBox error={failure} />
{/if}
<div bind:this={list} class="list-group flex flex-col gap-2">
	{#each qS.questions as q, i}
		<div data-id={q.id} class="list-group-item rounded-xl bg-gray-100/50 p-4 dark:bg-slate-800/50">
			<div class="w-full">
				<div class="flex items-center gap-2 md:gap-4">
					<i class="handle fa-solid fa-grip-vertical cursor-move text-gray-500 dark:text-slate-400"
					></i>

					<div class="w-full">
						{q.label}
						<button
							type="button"
							disabled={loading[q.id]}
							class="text-red-300 transition duration-300 hover:text-red-500 disabled:cursor-not-allowed dark:text-red-500/50 dark:hover:text-red-500"
							title="Remove"
							onclick={() => del(q)}
						>
							{#if loading[q.id]}
								<i class="fa-solid fa-spinner animate-spin"></i>
							{:else}
								<i class="fa-solid fa-xmark"></i>
							{/if}
						</button>
						<button
							type="button"
							class="flex w-full cursor-pointer select-none justify-between font-medium text-gray-500 transition duration-300 hover:text-blurple dark:text-slate-400 dark:hover:text-blurple"
							onclick={() => (expanded = expanded === q.id ? null : q.id)}
						>
							<span class="text-sm"> Click to {expanded === q.id ? 'collapse' : 'expand'}</span>
							<i
								class="fa-solid {expanded === q.id
									? 'fa-angle-up'
									: 'fa-angle-down'} self-end text-xl"
							></i>
						</button>
					</div>
				</div>
				{#if expanded === q.id}
					<div class="my-4 text-sm">
						<div class="grid grid-cols-1 gap-3">
							<div>
								<label class="font-medium">
									Type
									<Required />
									<i
										class="fa-solid fa-circle-question cursor-help text-gray-500 dark:text-slate-400"
										title="What type of input should the question use?"
									></i>
									<select
										class="input form-select text-sm"
										required
										bind:value={q.type}
										onchange={() => applyTypeDefaults(qS.questions[i])}
									>
										<option value={null} class="p-1" disabled>Select an input type</option>
										{#each offered as type (type.value)}
											<option value={type.value} class="p-1">{type.label}</option>
										{/each}
									</select>
								</label>
								{#if hintFor(q.type)}
									<p class="mt-1 text-xs text-gray-500 dark:text-slate-400">{hintFor(q.type)}</p>
								{/if}
							</div>

							{#if EDITORS[kindOf(q.type)]}
								{@const Editor = EDITORS[kindOf(q.type)]}
								<Editor bind:question={qS.questions[i]} />
							{/if}
						</div>
					</div>
				{/if}
			</div>
		</div>
	{/each}
</div>
