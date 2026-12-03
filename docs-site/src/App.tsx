import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowLeft,
  ArrowRight,
  ChevronDown,
  FileText,
  Menu,
  Moon,
  Search,
  Sun,
  X,
} from 'lucide-react';
import {
  DOC_GROUPS,
  getDocBySlug,
  getNeighborDocs,
  searchDocs,
  type SearchHit,
} from './docs';
import { MarkdownDoc } from './MarkdownDoc';

function parseHash(): { slug: string; sectionId?: string } {
  const raw = window.location.hash.replace(/^#/, '').trim();
  if (!raw) return { slug: 'what-is-kenshio' };
  const [slugPart, sectionPart] = raw.split('/');
  const slug = decodeURIComponent(slugPart || 'what-is-kenshio');
  const sectionId = sectionPart ? decodeURIComponent(sectionPart) : undefined;
  return { slug, sectionId };
}

export function App() {
  const initial = parseHash();
  const [activeSlug, setActiveSlug] = useState<string>(() => getDocBySlug(initial.slug).slug);
  const [pendingSection, setPendingSection] = useState<string | undefined>(initial.sectionId);
  const [activeHeadingId, setActiveHeadingId] = useState<string>('');
  const [mobileNavOpen, setMobileNavOpen] = useState(false);
  const [mobileTocOpen, setMobileTocOpen] = useState(false);
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [selectedHit, setSelectedHit] = useState(0);
  const [dark, setDark] = useState<boolean>(() =>
    document.documentElement.classList.contains('dark'),
  );

  const searchInputRef = useRef<HTMLInputElement>(null);

  const currentDoc = useMemo(() => getDocBySlug(activeSlug), [activeSlug]);
  const { prev, next } = useMemo(() => getNeighborDocs(currentDoc.slug), [currentDoc.slug]);
  const searchResults = useMemo(() => searchDocs(searchQuery), [searchQuery]);

  const navigate = useCallback((targetSlug: string, sectionId?: string) => {
    const resolved = getDocBySlug(targetSlug);
    const nextHash = sectionId ? `#${resolved.slug}/${encodeURIComponent(sectionId)}` : `#${resolved.slug}`;
    if (window.location.hash !== nextHash) {
      window.history.pushState(null, '', nextHash);
    }
    setActiveSlug(resolved.slug);
    setPendingSection(sectionId);
    setMobileNavOpen(false);
    setMobileTocOpen(false);
    setSearchOpen(false);
    if (!sectionId) {
      window.scrollTo({ top: 0, behavior: 'auto' });
    }
  }, []);

  // Sync browser back/forward
  useEffect(() => {
    const onHashChange = () => {
      const parsed = parseHash();
      const resolved = getDocBySlug(parsed.slug);
      setActiveSlug(resolved.slug);
      setPendingSection(parsed.sectionId);
      if (!parsed.sectionId) {
        window.scrollTo({ top: 0, behavior: 'auto' });
      }
    };
    window.addEventListener('hashchange', onHashChange);
    return () => window.removeEventListener('hashchange', onHashChange);
  }, []);

  // Update page title & scroll to requested section
  useEffect(() => {
    document.title = `${currentDoc.title} · Kenshio 文档`;
    if (pendingSection) {
      const timer = window.setTimeout(() => {
        const el = document.getElementById(pendingSection);
        if (el) {
          el.scrollIntoView({ behavior: 'smooth' });
          setActiveHeadingId(pendingSection);
        }
        setPendingSection(undefined);
      }, 40);
      return () => window.clearTimeout(timer);
    }
    setActiveHeadingId(currentDoc.headings[0]?.id ?? '');
  }, [currentDoc, pendingSection]);

  // Right TOC scroll-spy
  useEffect(() => {
    if (currentDoc.headings.length === 0) return;
    const elements = currentDoc.headings
      .map((h) => document.getElementById(h.id))
      .filter((el): el is HTMLElement => el !== null);
    if (elements.length === 0) return;

    const observer = new IntersectionObserver(
      (entries) => {
        const visible = entries
          .filter((entry) => entry.isIntersecting)
          .sort((a, b) => a.boundingClientRect.top - b.boundingClientRect.top);
        if (visible[0]?.target.id) {
          setActiveHeadingId(visible[0].target.id);
        }
      },
      { rootMargin: '-76px 0px -68% 0px', threshold: 0 },
    );

    for (const el of elements) observer.observe(el);
    return () => observer.disconnect();
  }, [currentDoc]);

  // Global keyboard shortcuts (Cmd/Ctrl+K and Escape)
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') {
        event.preventDefault();
        setSearchOpen((prevOpen) => !prevOpen);
        return;
      }
      if (event.key === 'Escape') {
        setSearchOpen(false);
        setMobileNavOpen(false);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  useEffect(() => {
    if (searchOpen) {
      setSelectedHit(0);
      window.setTimeout(() => searchInputRef.current?.focus(), 20);
    } else {
      setSearchQuery('');
    }
  }, [searchOpen]);

  const toggleTheme = () => {
    const nextDark = !dark;
    setDark(nextDark);
    document.documentElement.classList.toggle('dark', nextDark);
    try {
      localStorage.setItem('kenshio-docs-theme', nextDark ? 'dark' : 'light');
    } catch {
      // ignore storage errors
    }
  };

  const openHit = (hit: SearchHit) => {
    navigate(hit.slug, hit.sectionId);
  };

  const scrollToHeading = (id: string) => {
    const el = document.getElementById(id);
    if (el) {
      el.scrollIntoView({ behavior: 'smooth' });
      setActiveHeadingId(id);
      setMobileTocOpen(false);
    }
  };

  const renderSidebarNav = () => (
    <nav aria-label="文档导航" className="space-y-6">
      {DOC_GROUPS.map((group) => (
        <div key={group.title}>
          <div className="mb-2 px-2.5 text-[13px] font-semibold text-[var(--docs-text)]">
            {group.title}
          </div>
          <ul className="space-y-0.5">
            {group.items.map((item) => {
              const active = item.slug === currentDoc.slug;
              return (
                <li key={item.slug}>
                  <a
                    href={`#${item.slug}`}
                    onClick={(e) => {
                      e.preventDefault();
                      navigate(item.slug);
                    }}
                    className={`block rounded-md px-2.5 py-1.5 text-[14px] docs-transition-colors ${
                      active
                        ? 'bg-[var(--docs-accent-soft)] font-medium text-[var(--docs-accent)]'
                        : 'text-[var(--docs-muted)] hover:bg-[var(--docs-subtle)] hover:text-[var(--docs-text)]'
                    }`}
                    aria-current={active ? 'page' : undefined}
                  >
                    {item.title}
                  </a>
                </li>
              );
            })}
          </ul>
        </div>
      ))}
    </nav>
  );

  return (
    <div className="min-h-screen flex flex-col bg-[var(--docs-bg)] text-[var(--docs-text)]">
      {/* Single-line opaque sticky header */}
      <header className="docs-header sticky top-0 z-30 h-14 w-full">
        <div className="mx-auto flex h-full max-w-[1380px] items-center justify-between gap-3 px-4 sm:px-6">
          <div className="flex items-center gap-2.5 min-w-0">
            <button
              type="button"
              onClick={() => setMobileNavOpen(true)}
              className="inline-flex lg:hidden h-9 w-9 items-center justify-center rounded-md text-[var(--docs-muted)] hover:bg-[var(--docs-subtle)] hover:text-[var(--docs-text)] docs-transition-colors cursor-pointer"
              aria-label="打开文档目录"
            >
              <Menu className="h-5 w-5" />
            </button>
            <a
              href="#what-is-kenshio"
              onClick={(e) => {
                e.preventDefault();
                navigate('what-is-kenshio');
              }}
              className="flex items-center gap-2.5 text-[var(--docs-text)] no-underline"
            >
              <span className="docs-brand-mark inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-lg text-[14px] font-semibold">
                汐
              </span>
              <span className="text-[15px] font-semibold tracking-tight whitespace-nowrap">
                Kenshio 文档
              </span>
            </a>
          </div>

          <div className="flex items-center gap-2 sm:gap-3">
            <nav aria-label="快捷入口" className="hidden md:flex items-center gap-1 mr-1">
              {[
                { slug: 'what-is-kenshio', label: '指南' },
                { slug: 'plugin-dev', label: '插件开发' },
                { slug: 'roadmap', label: '路线图' },
              ].map((link) => {
                const isActive = currentDoc.slug === link.slug;
                return (
                  <a
                    key={link.slug}
                    href={`#${link.slug}`}
                    onClick={(e) => {
                      e.preventDefault();
                      navigate(link.slug);
                    }}
                    className={`rounded-md px-2.5 py-1.5 text-[14px] docs-transition-colors whitespace-nowrap ${
                      isActive
                        ? 'text-[var(--docs-accent)] font-medium'
                        : 'text-[var(--docs-muted)] hover:text-[var(--docs-text)]'
                    }`}
                  >
                    {link.label}
                  </a>
                );
              })}
            </nav>

            <button
              type="button"
              onClick={() => setSearchOpen(true)}
              className="inline-flex h-9 items-center gap-2 rounded-lg border border-[var(--docs-border)] bg-[var(--docs-subtle)] px-3 text-[13.5px] text-[var(--docs-muted)] hover:border-[var(--docs-accent-border)] hover:text-[var(--docs-text)] docs-transition-colors cursor-pointer"
              aria-label="搜索文档"
            >
              <Search className="h-4 w-4 shrink-0" />
              <span className="hidden sm:inline">搜索文档…</span>
              <kbd className="hidden sm:inline-block rounded border border-[var(--docs-border)] bg-[var(--docs-surface)] px-1.5 py-0.5 font-mono text-[12px] text-[var(--docs-muted)]">
                ⌘K
              </kbd>
            </button>

            <button
              type="button"
              onClick={toggleTheme}
              className="inline-flex h-9 w-9 items-center justify-center rounded-lg border border-[var(--docs-border)] bg-[var(--docs-surface)] text-[var(--docs-muted)] hover:text-[var(--docs-text)] hover:bg-[var(--docs-subtle)] docs-transition-colors cursor-pointer"
              aria-label={dark ? '切换到浅色模式' : '切换到深色模式'}
              title={dark ? '切换到浅色模式' : '切换到深色模式'}
            >
              {dark ? <Sun className="h-4 w-4" /> : <Moon className="h-4 w-4" />}
            </button>
          </div>
        </div>
      </header>

      {/* Main 3-column reading frame */}
      <div className="mx-auto flex w-full max-w-[1380px] flex-1">
        {/* Left desktop sidebar */}
        <aside className="hidden lg:block w-[252px] shrink-0 border-r border-[var(--docs-border)] bg-[var(--docs-surface)]">
          <div className="sticky top-14 max-h-[calc(100vh-3.5rem)] overflow-y-auto px-4 py-6">
            {renderSidebarNav()}
          </div>
        </aside>

        {/* Center article column */}
        <main className="min-w-0 flex-1 bg-[var(--docs-surface)]">
          <div className="mx-auto max-w-[780px] px-5 py-7 sm:px-10 sm:py-10">
            <div className="mb-3 text-[13px] text-[var(--docs-muted)]">
              {currentDoc.group}
            </div>

            {/* Mobile/tablet collapsible on-this-page TOC */}
            {currentDoc.headings.length > 0 && (
              <div className="xl:hidden mb-6 rounded-lg border border-[var(--docs-border)] bg-[var(--docs-bg)]">
                <button
                  type="button"
                  onClick={() => setMobileTocOpen((v) => !v)}
                  className="flex w-full items-center justify-between px-3.5 py-2.5 text-[13.5px] font-medium text-[var(--docs-text)] cursor-pointer"
                  aria-expanded={mobileTocOpen}
                >
                  <span>本页目录</span>
                  <ChevronDown
                    className={`h-4 w-4 text-[var(--docs-muted)] ${mobileTocOpen ? 'rotate-180' : ''}`}
                  />
                </button>
                {mobileTocOpen && (
                  <ul className="border-t border-[var(--docs-border)] px-3.5 py-2.5 space-y-1">
                    {currentDoc.headings.map((heading) => (
                      <li key={heading.id}>
                        <button
                          type="button"
                          onClick={() => scrollToHeading(heading.id)}
                          className={`block w-full text-left py-1 text-[13px] docs-transition-colors cursor-pointer ${
                            heading.level === 3 ? 'pl-3' : ''
                          } ${
                            activeHeadingId === heading.id
                              ? 'text-[var(--docs-accent)] font-medium'
                              : 'text-[var(--docs-muted)] hover:text-[var(--docs-text)]'
                          }`}
                        >
                          {heading.text}
                        </button>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            )}

            <MarkdownDoc markdown={currentDoc.markdown} onNavigate={navigate} />

            {/* Prev / Next footer */}
            <footer className="mt-12 grid grid-cols-1 sm:grid-cols-2 gap-3 border-t border-[var(--docs-border)] pt-6">
              {prev ? (
                <a
                  href={`#${prev.slug}`}
                  onClick={(e) => {
                    e.preventDefault();
                    navigate(prev.slug);
                  }}
                  className="group flex flex-col items-start rounded-lg border border-[var(--docs-border)] bg-[var(--docs-bg)] px-4 py-3.5 no-underline hover:border-[var(--docs-accent-border)] docs-transition-colors"
                >
                  <span className="inline-flex items-center gap-1 text-[13px] text-[var(--docs-muted)]">
                    <ArrowLeft className="h-3.5 w-3.5" />
                    上一篇
                  </span>
                  <span className="mt-1 text-[14px] font-medium text-[var(--docs-text)] group-hover:text-[var(--docs-accent)] docs-transition-colors">
                    {prev.title}
                  </span>
                </a>
              ) : (
                <div className="hidden sm:block" />
              )}

              {next ? (
                <a
                  href={`#${next.slug}`}
                  onClick={(e) => {
                    e.preventDefault();
                    navigate(next.slug);
                  }}
                  className="group flex flex-col items-end rounded-lg border border-[var(--docs-border)] bg-[var(--docs-bg)] px-4 py-3.5 text-right no-underline hover:border-[var(--docs-accent-border)] docs-transition-colors"
                >
                  <span className="inline-flex items-center gap-1 text-[13px] text-[var(--docs-muted)]">
                    下一篇
                    <ArrowRight className="h-3.5 w-3.5" />
                  </span>
                  <span className="mt-1 text-[14px] font-medium text-[var(--docs-text)] group-hover:text-[var(--docs-accent)] docs-transition-colors">
                    {next.title}
                  </span>
                </a>
              ) : (
                <div className="hidden sm:block" />
              )}
            </footer>
          </div>
        </main>

        {/* Right sticky TOC (xl+) */}
        <aside className="hidden xl:block w-[236px] shrink-0 border-l border-[var(--docs-border)] bg-[var(--docs-surface)]">
          <div className="sticky top-14 max-h-[calc(100vh-3.5rem)] overflow-y-auto px-5 py-7">
            <div className="mb-3 text-[13px] font-semibold text-[var(--docs-text)]">
              本页目录
            </div>
            {currentDoc.headings.length === 0 ? (
              <div className="text-[13px] text-[var(--docs-muted)]">暂无二级章节</div>
            ) : (
              <ul className="space-y-1 border-l border-[var(--docs-border)]">
                {currentDoc.headings.map((heading) => {
                  const active = activeHeadingId === heading.id;
                  return (
                    <li key={heading.id}>
                      <button
                        type="button"
                        onClick={() => scrollToHeading(heading.id)}
                        className={`-ml-px block w-full border-l-2 py-1 text-left text-[13px] leading-snug docs-transition-colors cursor-pointer ${
                          heading.level === 3 ? 'pl-5' : 'pl-3'
                        } ${
                          active
                            ? 'border-[var(--docs-accent)] font-medium text-[var(--docs-accent)]'
                            : 'border-transparent text-[var(--docs-muted)] hover:text-[var(--docs-text)]'
                        }`}
                      >
                        {heading.text}
                      </button>
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
        </aside>
      </div>

      {/* Mobile opaque sidebar drawer */}
      {mobileNavOpen && (
        <div className="fixed inset-0 z-50 lg:hidden flex">
          <div
            className="fixed inset-0"
            style={{ backgroundColor: 'var(--docs-scrim)' }}
            onClick={() => setMobileNavOpen(false)}
          />
          <div className="docs-drawer relative z-10 flex h-full w-[280px] max-w-[84vw] flex-col">
            <div className="flex h-14 items-center justify-between border-b border-[var(--docs-border)] px-4">
              <div className="flex items-center gap-2">
                <span className="docs-brand-mark inline-flex h-7 w-7 items-center justify-center rounded-lg text-[14px] font-semibold">
                  汐
                </span>
                <span className="text-[15px] font-semibold">Kenshio 文档</span>
              </div>
              <button
                type="button"
                onClick={() => setMobileNavOpen(false)}
                className="inline-flex h-8 w-8 items-center justify-center rounded-md text-[var(--docs-muted)] hover:bg-[var(--docs-subtle)] hover:text-[var(--docs-text)] cursor-pointer"
                aria-label="关闭目录"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <div className="flex-1 overflow-y-auto px-4 py-5">{renderSidebarNav()}</div>
          </div>
        </div>
      )}

      {/* Search modal */}
      {searchOpen && (
        <div
          className="fixed inset-0 z-50 flex items-start justify-center px-4 pt-[12vh]"
          style={{ backgroundColor: 'var(--docs-scrim)' }}
          onClick={() => setSearchOpen(false)}
        >
          <div
            className="w-full max-w-[560px] overflow-hidden rounded-xl border border-[var(--docs-border)] bg-[var(--docs-surface)] shadow-xl"
            onClick={(e) => e.stopPropagation()}
            role="dialog"
            aria-modal="true"
            aria-label="搜索文档"
          >
            <div className="flex items-center gap-2.5 border-b border-[var(--docs-border)] px-4 py-3">
              <Search className="h-4 w-4 shrink-0 text-[var(--docs-muted)]" />
              <input
                ref={searchInputRef}
                type="text"
                value={searchQuery}
                onChange={(e) => {
                  setSearchQuery(e.target.value);
                  setSelectedHit(0);
                }}
                onKeyDown={(e) => {
                  if (e.key === 'ArrowDown') {
                    e.preventDefault();
                    setSelectedHit((i) => Math.min(searchResults.length - 1, i + 1));
                  } else if (e.key === 'ArrowUp') {
                    e.preventDefault();
                    setSelectedHit((i) => Math.max(0, i - 1));
                  } else if (e.key === 'Enter' && searchResults[selectedHit]) {
                    e.preventDefault();
                    openHit(searchResults[selectedHit]);
                  }
                }}
                placeholder="搜索文档标题、配置项、SDK、命令或排障关键词…"
                className="w-full bg-transparent text-[14px] text-[var(--docs-text)] placeholder:text-[var(--docs-muted)] focus:outline-none"
              />
              <button
                type="button"
                onClick={() => setSearchOpen(false)}
                className="inline-flex h-7 w-7 items-center justify-center rounded-md text-[var(--docs-muted)] hover:bg-[var(--docs-subtle)] hover:text-[var(--docs-text)] cursor-pointer"
                aria-label="关闭搜索"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <div className="max-h-[54vh] overflow-y-auto p-2">
              {searchResults.length === 0 ? (
                <div className="px-4 py-8 text-center text-[14px] text-[var(--docs-muted)]">
                  未找到包含「{searchQuery}」的文档内容
                </div>
              ) : (
                <ul className="space-y-1">
                  {searchResults.map((hit, idx) => {
                    const active = idx === selectedHit;
                    return (
                      <li key={`${hit.slug}-${hit.sectionId ?? 'root'}-${idx}`}>
                        <button
                          type="button"
                          onMouseEnter={() => setSelectedHit(idx)}
                          onClick={() => openHit(hit)}
                          className={`flex w-full items-start gap-3 rounded-lg px-3 py-2.5 text-left docs-transition-colors cursor-pointer ${
                            active
                              ? 'bg-[var(--docs-accent-soft)]'
                              : 'hover:bg-[var(--docs-subtle)]'
                          }`}
                        >
                          <FileText
                            className={`mt-0.5 h-4 w-4 shrink-0 ${
                              active ? 'text-[var(--docs-accent)]' : 'text-[var(--docs-muted)]'
                            }`}
                          />
                          <div className="min-w-0 flex-1">
                            <div className="flex flex-wrap items-center gap-1.5 text-[14px] font-medium text-[var(--docs-text)]">
                              <span>{hit.pageTitle}</span>
                              {hit.sectionTitle && (
                                <span className="text-[13px] font-normal text-[var(--docs-muted)]">
                                  / {hit.sectionTitle}
                                </span>
                              )}
                            </div>
                            <div className="mt-0.5 truncate text-[13px] text-[var(--docs-muted)]">
                              {hit.snippet}
                            </div>
                          </div>
                        </button>
                      </li>
                    );
                  })}
                </ul>
              )}
            </div>

            <div className="flex items-center justify-between border-t border-[var(--docs-border)] bg-[var(--docs-bg)] px-4 py-2 text-[13px] text-[var(--docs-muted)]">
              <span>↑↓ 选择 · Enter 跳转 · Esc 关闭</span>
              <span>共 {searchResults.length} 条</span>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
