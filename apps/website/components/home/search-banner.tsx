import { KIZUNA_SEARCH_URL } from '@/lib/site'

export function SearchBanner() {
  return (
    <a
      href={KIZUNA_SEARCH_URL}
      target="_blank"
      rel="noopener noreferrer"
      className="search-banner group border-site-border text-site-text relative isolate block border-y"
    >
      <span className="site-container grid min-h-20 grid-cols-[auto_auto] items-center justify-center gap-x-2.5 py-4 text-sm font-medium tracking-tight sm:flex sm:gap-3 sm:text-base">
        <span
          aria-hidden="true"
          className="row-span-2 size-9 bg-[url('/brand/kizunasearch.svg')] bg-contain bg-center bg-no-repeat"
        />
        <span className="text-balance">Need full-text search for Supabase?</span>
        <span className="text-search-link inline-flex items-center gap-1 font-semibold underline-offset-4 group-hover:underline group-focus-visible:underline">
          Try KizunaSearch for free
          <svg
            aria-hidden="true"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
            className="size-4 motion-safe:transition-transform motion-safe:group-hover:translate-x-0.5 motion-safe:group-hover:-translate-y-0.5"
          >
            <path d="M5 19 19 5M6 5h13v13" />
          </svg>
        </span>
      </span>
    </a>
  )
}
