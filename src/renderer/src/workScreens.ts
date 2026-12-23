// Alterações, Arquivos e Git log num pedaço só: as três são pedidas juntas, logo após a primeira tela. Um pedido só
// baixa tudo; pedir cada uma à parte seria três leituras do disco para o mesmo ganho. Só lazyScreens.ts importa este
// módulo, sempre por import().
export { ChangesView } from './components/ChangesView'
export { FilesPanes } from './components/FilesView'
export { GitLogView } from './components/GitLogView'
