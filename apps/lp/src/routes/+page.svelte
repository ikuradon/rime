<script lang="ts">
  import { asset } from "$app/paths";
  import { APP_NAME, DESIGN_NOTE, FOOTER, LEAD, SECTIONS, STATUS, TAGLINE } from "#lib";
</script>

<svelte:head>
  <title>{APP_NAME} — NIP-46 リモート署名器（設計段階）</title>
  <meta name="description" content={TAGLINE} />
</svelte:head>

<header class="hero">
  <img src={asset("icon-192.png")} width="96" height="96" alt="" />
  <h1>{APP_NAME}</h1>
  <p class="tagline">{TAGLINE}</p>
  <p class="status">{STATUS}</p>
</header>

<main>
  <p class="lead">{LEAD}</p>
  <p class="note">{DESIGN_NOTE}</p>
  {#each SECTIONS as section (section.id)}
    <section id={section.id}>
      <h2>{section.heading}</h2>
      {#each section.body as paragraph, i (i)}
        <p>{paragraph}</p>
      {/each}
      {#if section.items}
        <ul>
          {#each section.items as item, i (i)}
            <li>{item}</li>
          {/each}
        </ul>
      {/if}
    </section>
  {/each}
</main>

<footer>{FOOTER}</footer>

<style>
  .hero,
  main,
  footer {
    max-width: 42rem;
    margin: 0 auto;
    padding: 0 1.25rem;
  }

  .hero {
    padding-top: 3rem;
    text-align: center;
  }

  .hero img {
    border-radius: 20%;
  }

  h1 {
    margin: 0.5rem 0 0;
    font-size: 2.25rem;
    line-height: 1.2;
  }

  .tagline {
    margin: 0.5rem 0;
    color: var(--muted);
  }

  .status {
    display: inline-block;
    margin: 0.5rem 0 0;
    padding: 0.25rem 0.75rem;
    border: 1px solid var(--accent);
    border-radius: 0.5rem;
    color: var(--accent);
    font-size: 0.9rem;
  }

  .lead {
    margin: 2rem 0 0.5rem;
    font-size: 1.1rem;
  }

  .note {
    margin: 0 0 2rem;
    color: var(--muted);
    font-size: 0.95rem;
  }

  section {
    margin: 0 0 1.5rem;
    padding: 1rem 1.25rem;
    border: 1px solid var(--rule);
    border-radius: 0.75rem;
    background: var(--card);
  }

  h2 {
    margin: 0 0 0.5rem;
    font-size: 1.25rem;
  }

  p {
    margin: 0.5rem 0;
  }

  ul {
    margin: 0.5rem 0;
    padding-left: 1.25rem;
  }

  li {
    margin: 0.5rem 0;
  }

  footer {
    padding-top: 1rem;
    padding-bottom: 2rem;
    color: var(--muted);
    font-size: 0.85rem;
    text-align: center;
  }
</style>
