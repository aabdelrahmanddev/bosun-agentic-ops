import { useSearchParams } from 'react-router';
import { Page } from '../../ui/Page.tsx';
import { TabPanel, Tabs } from '../../ui/Tabs.tsx';
import { AskTab } from './AskTab.tsx';
import { OntologyTab } from './OntologyTab.tsx';

const TABS = [
  { id: 'ontology', label: 'Ontology' },
  { id: 'ask', label: 'Ask' },
] as const;

type TabId = (typeof TABS)[number]['id'];

export function UnderstandScreen() {
  const [search, setSearch] = useSearchParams();
  const selected: TabId = search.get('view') === 'ask' ? 'ask' : 'ontology';
  const select = (id: TabId) =>
    setSearch((current) => {
      const next = new URLSearchParams(current);
      if (id === 'ontology') {
        next.delete('view');
      } else {
        next.set('view', id);
      }
      return next;
    });

  return (
    <Page
      title="Understand"
      lead="What your company's words mean and which rules apply. Every rule an agent uses traces to a sentence a person approved."
    >
      <div>
        <Tabs label="Views of your company's context" tabs={TABS} selected={selected} onSelect={select} />
        <TabPanel id={selected}>{selected === 'ontology' ? <OntologyTab /> : <AskTab />}</TabPanel>
      </div>
    </Page>
  );
}
