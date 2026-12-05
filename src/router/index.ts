import { createRouter, createWebHistory } from 'vue-router';
import SearchView from '../views/SearchView.vue';
import CollectionsView from '../views/CollectionsView.vue';
import ChatView from '../views/ChatView.vue';
import AccountView from '../views/AccountView.vue';

const router = createRouter({
    history: createWebHistory(),
    routes: [
        {
            path: '/',
            name: 'home',
            component: SearchView,
        },
        {
            path: '/library',
            name: 'library',
            component: CollectionsView,
        },
        {
            path: '/chat',
            name: 'chat',
            component: ChatView,
        },
        {
            path: '/chat/account',
            name: 'account',
            component: AccountView,
        },
    ],
});

export default router;
